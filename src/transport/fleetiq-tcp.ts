import type { Socket } from "node:net";
import { Effect } from "effect";
import { deliveryWindow } from "../session/fleetiq-tcp.ts";
import { SessionError } from "../session/state.ts";
import { encodeFleetIqPacket, readFleetIqPacket } from "../wire/fleetiq-tcp.ts";

import { openSocket } from "./tcp.ts";

/** Schedule against absolute monotonic milliseconds. The returned function disarms the wakeup. */
export type FleetIqClock = {
  now: () => number;
  at: (deadline: number, wake: () => void) => () => void;
};

const elapsed: FleetIqClock = {
  now: () => performance.now(),
  at(deadline, wake) {
    const timer = setTimeout(wake, Math.ceil(deadline - performance.now()));
    return () => clearTimeout(timer);
  },
};

/** Private bench settings. Supply SHA-256 over the marker, version, original type and complete body. */
type Options = {
  host: string;
  port: number;
  deviceId: string;
  digest: (bytes: Buffer) => Buffer;
  clock?: FleetIqClock;
  failures?: number;
  maxAttempts?: number;
  retryMs?: (failures: number) => number;
  receiptMs?: number;
  assemblyMs?: number;
  idleMs?: number;
  totalMs?: number;
  signal?: AbortSignal;
};

/** The stop reason never substitutes for the per-record outcomes. */
type Status =
  | "complete"
  | "connection-closed"
  | "unexpected-reply"
  | "login-refused"
  | "ack-timeout"
  | "run-timeout"
  | "login-timeout"
  | "assembly-timeout"
  | "cancelled";

/** Only the frozen delivery window and policy survive socket replacement. */
type Run = {
  hello: Buffer;
  window?: ReturnType<typeof deliveryWindow>;
  clock: FleetIqClock;
  failures: number;
  receiptMs: number;
  assemblyMs: number;
  idleMs: number;
  end: number;
  signal?: AbortSignal;
};

/** Wait without a socket and wake immediately on cancellation. */
function delay(clock: FleetIqClock, ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    const disarm = clock.at(clock.now() + ms, finish);
    function finish() {
      disarm();
      signal?.removeEventListener("abort", finish);
      resolve();
    }
    signal?.addEventListener("abort", finish);
    if (signal?.aborted) finish();
  });
}

const activeDevices = new Set<string>();

/** One synthetic exchange, or an idle probe if no packet is supplied. Retry only after releasing the socket. */
export async function runFleetIq(options: Options, bytes?: Buffer) {
  const { deviceId } = options;
  if (activeDevices.has(deviceId)) throw new SessionError("invalid-session");
  activeDevices.add(deviceId);
  try {
    return await deliver(options, bytes);
  } finally {
    activeDevices.delete(deviceId);
  }
}

/** Preserve the total budget through reconnection, including the wait between attempts. */
async function deliver(options: Options, bytes?: Buffer) {
  const {
    deviceId,
    clock = elapsed,
    signal,
    failures = 0,
    maxAttempts = 1,
    receiptMs = 30000,
    assemblyMs = 30000,
    idleMs = 120000,
    totalMs = 3600000,
    host,
    port,
  } = options;
  if (
    !/^[A-Z0-9][A-Z0-9-]{2,31}$/.test(deviceId) ||
    !Number.isSafeInteger(failures) ||
    failures < 0 ||
    !Number.isInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > 100 ||
    [receiptMs, assemblyMs, idleMs, totalMs].some(
      (ms) => !Number.isInteger(ms) || ms < 1 || ms > 86400000,
    )
  )
    throw new SessionError("invalid-session");
  const run: Run = {
    hello: encodeFleetIqPacket(1, [Buffer.from(deviceId)]),
    window: bytes && deliveryWindow(bytes, options.digest),
    clock,
    signal,
    failures,
    receiptMs,
    assemblyMs,
    idleMs,
    end: clock.now() + totalMs,
  };
  let attempts = 0;
  let status: Status = "cancelled";
  while (!signal?.aborted) {
    if (clock.now() >= run.end) {
      status = "run-timeout";
      break;
    }
    attempts++;
    status = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(openSocket({ host, port }), ({ socket }) =>
          exchange(socket, run),
        ),
      ),
    );
    if (
      status === "complete" ||
      status === "cancelled" ||
      status === "run-timeout"
    )
      break;
    run.failures = Math.min(Number.MAX_SAFE_INTEGER, run.failures + 1);
    if (attempts === maxAttempts || status === "login-refused") break;
    const ms =
      options.retryMs?.(run.failures) ??
      1000 * 2 ** Math.min(10, run.failures - 1);
    if (!Number.isSafeInteger(ms) || ms < 0)
      throw new SessionError("invalid-session");
    await delay(
      clock,
      Math.max(0, Math.min(ms, 900000, run.end - clock.now())),
      signal,
    );
    status = "cancelled";
  }
  return {
    status,
    outcomes: run.window?.outcomes ?? [],
    attempts,
    failures: run.failures,
  };
}

/** Keep the receive prefix, phase and timers local to this socket. */
function exchange(socket: Socket, run: Run) {
  const { hello, window, clock, signal } = run;
  return Effect.callback<Status>((resume) => {
    let phase: "login" | "ready" | "pending" | "idle" | "probe" = "login";
    const token = Buffer.alloc(4);
    let prefix: Buffer = Buffer.alloc(0);
    let deadline = clock.now() + run.receiptMs;
    let assembly = Infinity;
    let disarm: (() => void) | undefined;
    let retired = false;

    /** Retire callbacks before the Effect scope destroys the socket. */
    function cleanup() {
      retired = true;
      disarm?.();
      socket.off("data", data);
      socket.off("close", closed);
      socket.off("end", closed);
      signal?.removeEventListener("abort", cancel);
    }
    function finish(status: Status) {
      cleanup();
      resume(Effect.succeed(status));
    }
    function closed() {
      finish("connection-closed");
    }
    function cancel() {
      finish("cancelled");
    }

    /** Check elapsed time on every read so a deferred timer cannot admit late receipts. */
    function expired(now: number) {
      if (retired) return true;
      if (now >= run.end) finish("run-timeout");
      else if (now >= assembly && assembly <= deadline)
        finish("assembly-timeout");
      else if (now >= deadline) {
        if (phase === "idle") {
          socket.write(encodeFleetIqPacket(3, [token]));
          phase = "probe";
          deadline = now + run.receiptMs;
        } else finish(phase === "login" ? "login-timeout" : "ack-timeout");
      }
      return retired;
    }

    /** Schedule the earliest deadline without moving the others. */
    function arm() {
      disarm?.();
      disarm = clock.at(Math.min(deadline, assembly, run.end), () => {
        if (!expired(clock.now())) arm();
      });
    }

    /** Consume complete packets in order and retain only an unfinished prefix. */
    function data(chunk: Buffer) {
      const now = clock.now();
      if (expired(now)) return;
      prefix = Buffer.concat([prefix, chunk]);
      while (prefix.length) {
        const read = readFleetIqPacket(prefix);
        if (read.kind === "need_more") {
          if (assembly === Infinity) assembly = now + run.assemblyMs;
          break;
        }
        if (read.kind !== "packet") return finish("unexpected-reply");
        assembly = Infinity;
        prefix = prefix.subarray(read.consumed);
        const packet = read.packet;
        if (phase === "login") {
          if (packet.type !== "welcome") return finish("unexpected-reply");
          if (!packet.accepted) return finish("login-refused");
          phase = window ? "ready" : "idle";
        } else if (packet.type === "ping")
          socket.write(encodeFleetIqPacket(4, [packet.token]));
        else if (packet.type === "receipt") {
          if (phase === "pending" && window?.match(packet.entries)) {
            run.failures = 0;
            if (!window.outcomes.includes(null)) return finish("complete");
          }
        } else if (packet.type === "pong") {
          if (phase === "probe" && packet.token.equals(token))
            return finish("complete");
        } else if (packet.type !== "queue_reset_ack")
          return finish("unexpected-reply");
      }

      // Drain coalesced controls and stale receipts before offering any records.
      if (phase === "idle") deadline = now + run.idleMs;
      if (phase === "ready" && window && !prefix.length) {
        socket.write(window.packet());
        phase = "pending";
        deadline = clock.now() + run.receiptMs;
      }
      arm();
    }

    if (signal?.aborted) return cancel();
    signal?.addEventListener("abort", cancel);
    socket.on("data", data);
    socket.on("close", closed);
    socket.on("end", closed);
    socket.write(hello);
    arm();
    return Effect.sync(cleanup);
  });
}
