import dns, { type LookupAddress } from "node:dns";
import {
  createConnection,
  isIP,
  type LookupFunction,
  type Socket,
} from "node:net";
import { Cause, Effect, Exit, Scope } from "effect";
import { planFaults } from "../scenarios/faults.ts";
import { CommandFixture } from "../session/command.ts";
import {
  type DeliveryReceipt,
  privateTarget,
  SessionError,
  type SessionLimits,
  type SessionOptions,
  sessionLimits,
} from "../session/state.ts";
import { Codec8Frame, FrameError } from "../wire/codec8.ts";
import { CommandError } from "../wire/codec12.ts";

/**
 * Injectable all-address IPv4 lookup; admission must consider every answer before connecting.
 */
type ComposeResolver = (
  host: string,
  done: (error: Error | null, addresses?: readonly LookupAddress[]) => void,
) => void;

/** Pin the named local target to one verified numeric address; never retry DNS inside connect. */
export function composeLookup(
  resolve: ComposeResolver = (host, done) =>
    dns.lookup(host, { family: 4, all: true }, done),
): LookupFunction {
  return (host, _options, done) => {
    if (host !== "tcp-ingestion") {
      done(new SessionError("invalid-session"), "", 4);
      return;
    }
    resolve(host, (error, addresses) => {
      const firstAddress = addresses?.[0];
      if (
        error ||
        !firstAddress ||
        !addresses.every(({ address, family }) => {
          if (family !== 4 || isIP(address) !== 4) return false;
          const [first, second] = address.split(".").map(Number);
          return (
            first === 127 ||
            first === 10 ||
            (first === 172 &&
              second !== undefined &&
              second >= 16 &&
              second <= 31) ||
            (first === 192 && second === 168)
          );
        })
      ) {
        done(new SessionError("invalid-session"), "", 4);
        return;
      }
      done(null, firstAddress.address, 4);
    });
  };
}

/**
 * Writes one request and accumulates exactly one login byte or four ACK bytes.
 * Rejects stale buffered bytes, surplus replies, closure and expiry without logging
 * peer data. Scope interruption removes listeners; the enclosing scope owns the socket.
 */
function readReply(
  socket: Socket,
  bytes: Buffer,
  size: 1 | 4,
  expired: () => boolean,
  timeout: SessionError,
  splitAt: number | null = null,
  closeAfter = false,
  allowFollowing = false,
) {
  return Effect.callback<Buffer, SessionError>((resume) => {
    if (socket.destroyed || socket.readableEnded) {
      resume(Effect.fail(new SessionError("connection-closed")));
      return;
    }

    // Buffered bytes predate this request, so they cannot acknowledge it.
    if (socket.readableLength !== 0) {
      resume(Effect.fail(new SessionError("unexpected-reply")));
      return;
    }

    const reply = Buffer.alloc(size);
    let received = 0;
    const cleanup = () => {
      socket.off("readable", readable);
      socket.off("close", closed);
      socket.off("end", closed);
    };
    const finish = (result: Effect.Effect<Buffer, SessionError>) => {
      cleanup();
      resume(result);
    };
    const closed = () =>
      finish(Effect.fail(new SessionError("connection-closed")));

    /** Consumes only the outstanding reply size and checks the monotonic deadline first. */
    const readable = () => {
      if (expired()) {
        finish(Effect.fail(timeout));
        return;
      }
      const available = socket.readableLength;
      if (available > size - received && !allowFollowing) {
        finish(Effect.fail(new SessionError("unexpected-reply")));
      } else if (available > 0) {
        const chunk: Buffer = socket.read(Math.min(available, size - received));
        received += chunk.copy(reply, received);
        if (received === size) finish(Effect.succeed(reply));
      }
    };

    socket.on("close", closed);
    socket.on("end", closed);
    socket.on("readable", readable);
    if (splitAt === null) {
      if (closeAfter) socket.end(bytes);
      else socket.write(bytes);
    } else {
      socket.write(bytes.subarray(0, splitAt), (error) => {
        if (!error && !socket.destroyed) {
          if (closeAfter) socket.end(bytes.subarray(splitAt));
          else socket.write(bytes.subarray(splitAt));
        }
      });
    }
    return Effect.sync(cleanup);
  });
}

/**
 * Lifts expected policy failures into Effect’s typed channel; programming defects stay defects.
 */
function remainingBudget(limits: SessionLimits, at?: number) {
  return Effect.try({
    try: () => limits.remaining(at),
    catch: (error) => {
      if (error instanceof SessionError) return error;
      throw error;
    },
  });
}

/**
 * Bounds one request/reply by the smaller of per-exchange and whole-run budgets.
 * Uses monotonic checks as well as an Effect timeout so delayed event handling cannot
 * accept a late reply; failure categories distinguish login, ACK and run expiry.
 */
function exchange(
  socket: Socket,
  bytes: Buffer,
  size: 1 | 4,
  limits: SessionLimits,
  splitAt: number | null = null,
  closeAfter = false,
  allowFollowing = false,
) {
  return Effect.gen(function* () {
    const started = limits.now();
    const remaining = yield* remainingBudget(limits, started);
    const wait = Math.min(limits.ackDeadlineMs, remaining);
    const deadline = started + wait;
    const timeout = new SessionError(
      remaining <= limits.ackDeadlineMs
        ? "run-timeout"
        : size === 1
          ? "login-timeout"
          : "ack-timeout",
    );
    return yield* readReply(
      socket,
      bytes,
      size,
      () => limits.now() >= deadline,
      timeout,
      splitAt,
      closeAfter,
      allowFollowing,
    ).pipe(
      Effect.timeoutOrElse({
        duration: Math.ceil(wait),
        orElse: () => Effect.fail(timeout),
      }),
    );
  });
}

/**
 * Acquires a scoped TCP socket and waits for closure during release, including interruption.
 * The Compose target resolves once to an admitted numeric IPv4 address; literal
 * loopback targets bypass DNS. Socket errors never expose endpoints through output.
 */
export function openSocket({
  host,
  port,
}: Pick<SessionOptions, "host" | "port">) {
  if (!privateTarget(host, port)) throw new SessionError("invalid-session");
  return Effect.acquireRelease(
    Effect.sync(() => {
      const address = {
        host,
        port,
        highWaterMark: 64,
        noDelay: true,
        ...(host === "tcp-ingestion"
          ? { lookup: composeLookup(), family: 4, autoSelectFamily: false }
          : {}),
      };
      const socket = createConnection(address);

      // The close event reports transport failure without exposing endpoints.
      socket.on("error", () => {});
      const closed = new Promise<void>((resolve) =>
        socket.once("close", resolve),
      );
      return { socket, closed };
    }),
    ({ socket, closed }) =>
      Effect.promise(() => {
        socket.destroy();
        return closed;
      }),
  );
}

/**
 * Receives one bounded command and flushes its synthetic reply within the shared
 * monotonic budget. The caller has verified the final AVL ACK; scope interruption
 * removes listeners and closes the socket. Never retries a command exchange.
 */
function commandExchange(socket: Socket, limits: SessionLimits) {
  return Effect.gen(function* () {
    const remaining = yield* remainingBudget(limits);
    const wait = Math.min(limits.ackDeadlineMs, remaining);
    const deadline = limits.now() + wait;
    const timeout = new SessionError(
      remaining <= limits.ackDeadlineMs ? "run-timeout" : "command-timeout",
    );
    const fixture = new CommandFixture();
    fixture.avlAcknowledged();
    yield* Effect.callback<void, SessionError | CommandError>((resume) => {
      let writing = false;
      const cleanup = () => {
        socket.off("readable", readable);
        socket.off("close", closed);
        socket.off("end", closed);
      };
      const fail = (error: SessionError | CommandError) => {
        cleanup();
        resume(Effect.fail(error));
      };
      const closed = () => fail(new SessionError("connection-closed"));

      /** Reads only the bounded fixture window; surplus fails without buffering peer data. */
      const readable = () => {
        if (limits.now() >= deadline) {
          fail(timeout);
          return;
        }
        if (writing || socket.readableLength === 0) return;
        if (socket.readableLength > 27) {
          fail(new CommandError());
          return;
        }
        const chunk: Buffer = socket.read(socket.readableLength);
        let response: Buffer | null;
        try {
          response = fixture.receive(chunk);
        } catch (error) {
          if (error instanceof CommandError) {
            fail(error);
            return;
          }
          throw error;
        }
        if (response) {
          writing = true;
          socket.write(response, (error) => {
            if (error) {
              fail(new SessionError("connection-closed"));
              return;
            }
            if (limits.now() >= deadline) {
              fail(timeout);
              return;
            }
            cleanup();
            resume(Effect.void);
          });
        }
      };
      socket.on("readable", readable);
      socket.on("close", closed);
      socket.on("end", closed);
      readable();
      return Effect.sync(cleanup);
    }).pipe(
      Effect.timeoutOrElse({
        duration: Math.ceil(wait),
        orElse: () => Effect.fail(timeout),
      }),
    );
  });
}

// A run is bounded to sixteen batches. Wire owns the independent per-frame
// byte limit and admitted count (one Codec 8 record or up to sixteen Codec 8E records).
const maxBatches = 16;

/**
 * Sends 1–16 wire-owned frame snapshots after an accepted private-identity login.
 * Advances its cursor only after an exact count ACK and closes the scope before
 * retrying frozen bytes. Strict mode retires each successful socket; compliant-peer
 * mode may reuse it. ACK loss can duplicate remote acceptance. Returns local ACK
 * counts or throws SessionError; unexpected Effect defects remain internal failures.
 * The opt-in getinfo fixture allows one strict loopback batch, no retry, and one
 * bounded command response after its ACK. Product/Compose targets are forbidden.
 */
export async function sendBatches(
  frames: readonly (Buffer | Codec8Frame)[],
  options: SessionOptions,
  getinfoFixture?: true,
): Promise<DeliveryReceipt> {
  const limits = sessionLimits(options);
  if (frames.length === 0 || frames.length > maxBatches)
    throw new SessionError("invalid-session");
  if (
    getinfoFixture !== undefined &&
    (getinfoFixture !== true ||
      options.host === "tcp-ingestion" ||
      frames.length !== 1 ||
      limits.maxAttempts !== 1 ||
      limits.connectionPolicy !== "single-batch")
  )
    throw new SessionError("invalid-session");
  const frozen = frames.map((frame) => {
    try {
      return Codec8Frame.snapshot(frame);
    } catch (error) {
      if (error instanceof FrameError)
        throw new SessionError("invalid-session");
      throw error;
    }
  });
  const login = Buffer.alloc(17);
  login.writeUInt16BE(15);
  login.write(options.identity, 2, "ascii");

  const program = Effect.gen(function* () {
    let next = 0;
    let acknowledgedRecords = 0;
    let failures = 0;
    const connection = Effect.gen(function* () {
      yield* remainingBudget(limits);
      const { socket } = yield* openSocket(options);
      const accepted = yield* exchange(socket, login, 1, limits);
      if (accepted[0] !== 1)
        return yield* Effect.fail(new SessionError("login-refused"));

      for (const frame of frozen.slice(next)) {
        const reply = yield* exchange(
          socket,
          frame.bytes,
          4,
          limits,
          null,
          false,
          getinfoFixture === true,
        );
        if (reply.readUInt32BE() !== frame.recordCount)
          return yield* Effect.fail(new SessionError("ack-count"));
        acknowledgedRecords += frame.recordCount;
        next++;
        failures = 0;
        if (getinfoFixture) yield* commandExchange(socket, limits);
        if (limits.connectionPolicy === "single-batch") break;
      }
    }).pipe(Effect.scoped);

    // Scope closes before the retry predicate runs. The cursor advances only on ACK.
    const send = connection.pipe(
      Effect.retry({
        while: (error) =>
          Effect.gen(function* () {
            if (
              getinfoFixture === true ||
              error instanceof CommandError ||
              error.category === "login-refused" ||
              error.category === "run-timeout" ||
              error.category === "cancelled" ||
              ++failures >= limits.maxAttempts
            )
              return false;
            const remaining = yield* remainingBudget(limits);
            yield* Effect.sleep(Math.min(100, remaining));
            return true;
          }),
      }),
    );
    while (next < frozen.length) yield* send;
    return {
      status: "acknowledged",
      recordCount: acknowledgedRecords,
    } satisfies DeliveryReceipt;
  });

  const exit = await Effect.runPromiseExit(program, { signal: options.signal });
  if (Exit.isFailure(exit)) {
    if (Cause.hasInterruptsOnly(exit.cause))
      throw new SessionError("cancelled");
    throw Cause.squash(exit.cause);
  }
  return exit.value;
}

/** A serial batch port: the caller commits its durable ACK only after this promise resolves. */
export type BatchSender = (
  frame: Buffer | Codec8Frame,
) => Promise<DeliveryReceipt>;

/**
 * Owns one lazy session across a caller's durable ticks. Strict mode still retires
 * each ACKed socket; compliant-peer mode retains it until closure/failure/finally.
 * All calls share one monotonic budget. The caller must await sends and honor its
 * budget/cancellation while idle. Failure closes the Effect scope before retrying
 * the frozen packet; remote acceptance may therefore occur more than once.
 */
export async function withBatchSender<A>(
  options: SessionOptions,
  use: (send: BatchSender) => Promise<A>,
): Promise<A> {
  const controller = new AbortController();
  const settings = {
    ...options,
    signal: options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal,
  };
  const limits = sessionLimits(settings);
  const login = Buffer.alloc(17);
  login.writeUInt16BE(15);
  login.write(settings.identity, 2, "ascii");
  let scope: Scope.Closeable | undefined;
  let socket: Socket | undefined;
  let pending: Promise<DeliveryReceipt> | undefined;
  let closed = false;
  let terminal: SessionError | undefined;

  /** Closes without the aborted run signal so finalization always waits for socket release. */
  async function retire(): Promise<void> {
    const active = scope;
    scope = undefined;
    socket = undefined;
    if (active) await Effect.runPromise(Scope.close(active, Exit.void));
  }

  /** Preserves expected session errors and unexpected defects across the Promise boundary. */
  async function run<B>(task: Effect.Effect<B, SessionError>): Promise<B> {
    const exit = await Effect.runPromiseExit(task, { signal: settings.signal });
    if (Exit.isFailure(exit)) {
      if (Cause.hasInterruptsOnly(exit.cause))
        throw new SessionError("cancelled");
      throw Cause.squash(exit.cause);
    }
    return exit.value;
  }

  /** Snapshots once per durable batch; every retry uses exactly those bytes and count. */
  async function submit(frame: Buffer | Codec8Frame): Promise<DeliveryReceipt> {
    let frozen: ReturnType<typeof Codec8Frame.snapshot>;
    try {
      frozen = Codec8Frame.snapshot(frame);
    } catch (error) {
      if (error instanceof FrameError)
        throw new SessionError("invalid-session");
      throw error;
    }
    for (let attempt = 1; ; attempt++) {
      try {
        if (closed) throw new SessionError("cancelled");
        limits.remaining();
        if (terminal) throw terminal;
        if (socket?.destroyed || socket?.readableEnded) await retire();
        if (!socket) {
          const active = Effect.runSync(Scope.make());
          scope = active;
          socket = (await run(Scope.provide(openSocket(settings), active)))
            .socket;
          const accepted = await run(exchange(socket, login, 1, limits));
          if (accepted[0] !== 1) throw new SessionError("login-refused");
        }
        const reply = await run(exchange(socket, frozen.bytes, 4, limits));
        if (reply.readUInt32BE() !== frozen.recordCount)
          throw new SessionError("ack-count");
        if (limits.connectionPolicy === "single-batch") await retire();
        return { status: "acknowledged", recordCount: frozen.recordCount };
      } catch (error) {
        await retire();
        if (!(error instanceof SessionError)) throw error;
        const fatal = [
          "login-refused",
          "run-timeout",
          "cancelled",
          "invalid-session",
        ].includes(error.category);
        if (closed || fatal || attempt >= limits.maxAttempts) {
          if (
            fatal ||
            ["ack-count", "unexpected-reply"].includes(error.category)
          )
            terminal = error;
          throw error;
        }
        await run(Effect.sleep(Math.min(100, limits.remaining())));
      }
    }
  }

  /** Rejects overlapping or escaped sends; finalization owns the one pending operation. */
  const send: BatchSender = (frame) => {
    if (closed || pending)
      return Promise.reject(new SessionError("invalid-session"));
    pending = submit(frame).finally(() => {
      pending = undefined;
    });
    return pending;
  };
  try {
    const result = await use(send);
    if (pending) throw new SessionError("invalid-session");
    return result;
  } finally {
    closed = true;
    controller.abort();
    await pending?.catch(() => {});
    await retire();
  }
}

/** Sanitized observations only; a denial means no successful ACK, not proof of server validation. */
export type FaultReceipt = {
  status: "faults-completed";
  packets: number;
  acknowledged: number;
  denied: number;
  disconnected: number;
};

/**
 * Executes a bounded opt-in fault plan once per scheduled transmission, on fresh strict sockets.
 * Never retries, touches a durable queue or emits a normal delivery receipt. Cancellation and
 * whole-run expiry fail the run; malformed traffic receiving a positive ACK fails visibly.
 */
export async function sendFaultBatches(
  frames: readonly (Buffer | Codec8Frame)[],
  spec: unknown,
  options: SessionOptions & { unregisteredIdentity?: string },
): Promise<FaultReceipt> {
  const limits = sessionLimits({
    ...options,
    maxAttempts: options.maxAttempts ?? 1,
  });
  if (limits.maxAttempts !== 1 || limits.connectionPolicy !== "single-batch")
    throw new SessionError("invalid-session");
  const packets = planFaults(
    frames,
    spec,
    options.identity,
    options.unregisteredIdentity,
  );
  const result: FaultReceipt = {
    status: "faults-completed",
    packets: packets.length,
    acknowledged: 0,
    denied: 0,
    disconnected: 0,
  };
  const program = Effect.gen(function* () {
    for (const packet of packets) {
      yield* remainingBudget(limits);
      const connection = Effect.gen(function* () {
        const { socket } = yield* openSocket(options);
        const login = Buffer.alloc(17);
        login.writeUInt16BE(15);
        login.write(packet.identity, 2, "ascii");
        const accepted = yield* exchange(socket, login, 1, limits);
        if (accepted[0] !== 1)
          return yield* Effect.fail(new SessionError("login-refused"));
        if (packet.disconnect !== null) {
          if (packet.disconnect === "after") {
            const remaining = yield* remainingBudget(limits);
            const wait = Math.min(limits.ackDeadlineMs, remaining);
            const deadline = limits.now() + wait;
            const timeout = new SessionError(
              remaining <= limits.ackDeadlineMs
                ? "run-timeout"
                : "disconnect-timeout",
            );
            yield* Effect.callback<void, SessionError>((resume) => {
              const closed = () =>
                resume(
                  limits.now() >= deadline ? Effect.fail(timeout) : Effect.void,
                );
              socket.once("close", closed);

              // Drain replies only to finish FIN; this deliberate disconnect never credits an ACK.
              socket.resume();
              socket.end(packet.bytes);
              return Effect.sync(() => socket.off("close", closed));
            }).pipe(
              Effect.timeoutOrElse({
                duration: Math.ceil(wait),
                orElse: () => Effect.fail(timeout),
              }),
            );
          }
          result.disconnected++;
          return;
        }
        const reply = yield* exchange(
          socket,
          packet.bytes,
          4,
          limits,
          packet.splitAt,
          packet.closeAfter,
        );
        const count = reply.readUInt32BE();
        if (packet.deny) {
          if (count > 0)
            return yield* Effect.fail(new SessionError("fault-accepted"));
          result.denied++;
          return;
        }
        if (count !== packet.recordCount)
          return yield* Effect.fail(new SessionError("ack-count"));
        result.acknowledged++;
      }).pipe(
        Effect.scoped,
        Effect.catch((error) => {
          if (
            packet.deny &&
            [
              "login-refused",
              "connection-closed",
              "login-timeout",
              "ack-timeout",
            ].includes(error.category)
          ) {
            result.denied++;
            return Effect.void;
          }
          return Effect.fail(error);
        }),
      );
      yield* connection;
      yield* remainingBudget(limits);
    }
    return result;
  });
  const exit = await Effect.runPromiseExit(program, { signal: options.signal });
  if (Exit.isFailure(exit)) {
    if (Cause.hasInterruptsOnly(exit.cause))
      throw new SessionError("cancelled");
    throw Cause.squash(exit.cause);
  }
  return exit.value;
}
