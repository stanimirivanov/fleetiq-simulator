import { connect, type TLSSocket } from "node:tls";
import { Effect } from "effect";
import type {
  QualificationAttempt,
  QualificationPublication,
} from "../session/canrover-qualification.ts";
import type { MqttAttempt, MqttResult } from "../session/mqtt.ts";
import {
  canRoverAck,
  canRoverBoot,
  canRoverClientId,
  canRoverEvent,
  canRoverPrefix,
} from "../wire/canrover.ts";
import { mqttClientId, mqttReceipt, mqttUplink } from "../wire/mqtt.ts";

/** Private PEM material for one explicitly selected loopback test broker. */
export type MqttTarget = {
  version: "3.1.1" | "5.0";
  port: number;
  ca: string;
  cert: string;
  key: string;
};

const gatewayProfile = Object.freeze({
  clientId: mqttClientId,
  uplink: mqttUplink,
  receipt: mqttReceipt,
  keepAliveSeconds: 30,
  maxIdleSeconds: 10,
});
const bootProfile = Object.freeze({
  clientId: canRoverClientId,
  uplink: canRoverEvent,
  receipt: canRoverAck,
  keepAliveSeconds: 180,
  maxIdleSeconds: 120,
});

/** Each connection uses one fixed set of grants and timing limits. */
type Profile = typeof gatewayProfile | typeof bootProfile;

/** Encode a minimal Remaining Length within the unchanged 1 KiB total packet cap. */
function packet(header: number, ...fields: Buffer[]) {
  const body = Buffer.concat(fields);
  if (body.length > 1021) throw new Error("mqtt-packet");
  const prefix =
    body.length < 128
      ? Buffer.of(header, body.length)
      : Buffer.of(header, (body.length & 127) | 128, body.length >> 7);
  return Buffer.concat([prefix, body]);
}

const field = (s: string) =>
  Buffer.concat([Buffer.from([0, s.length]), Buffer.from(s)]);

/**
 * OASIS MQTT §3.1, §3.8, §3.3. Subscribe with ID 1 before publishing.
 * Expiry defaults to zero. Keepalive exceeds the profile deadline.
 * MQTT 5 advertises one inbound exchange and a 1 KiB total packet limit.
 * Retain As Published preserves the flag for rejection at the gateway.
 */
function handshake(v5: boolean, profile: Profile, will?: Buffer) {
  const properties = Buffer.from(v5 ? [8, 0x21, 0, 1, 0x27, 0, 0, 4, 0] : []);
  const empty = Buffer.from(v5 ? [0] : []);
  return {
    profile,
    connect: packet(
      0x10,
      field("MQTT"),
      Buffer.from([v5 ? 5 : 4, will ? 0x2e : 2, 0, profile.keepAliveSeconds]),
      properties,
      field(profile.clientId),
      ...(will
        ? [
            empty,
            field(`${canRoverPrefix}status`),
            Buffer.of(0, will.length),
            will,
          ]
        : []),
    ),
    subscribe: packet(
      0x82,
      Buffer.from([0, 1]),
      empty,
      field(profile.receipt),
      Buffer.from([v5 ? 9 : 1]),
    ),
  };
}

/** Keep the single-publication profiles independent of qualification traffic. */
function requests(
  v5: boolean,
  payload: Buffer,
  packetId: number,
  profile: Profile,
) {
  const empty = Buffer.from(v5 ? [0] : []);
  return {
    ...handshake(v5, profile),
    publish: packet(
      0x32,
      field(profile.uplink),
      Buffer.from([0, packetId]),
      empty,
      payload,
    ),
  };
}

/** Admit only clean, successful sessions with understood, nonduplicated limits. */
function negotiated(
  body: Buffer,
  v5: boolean,
  required: number,
  idleSeconds: number,
  needsRetention = false,
) {
  if (body[0] !== 0 || body[1] !== 0) return false;
  if (!v5) return body.length === 2;
  if (body[2] !== body.length - 3) return false;
  const seen = new Set<number>();
  for (let i = 3; i < body.length; ) {
    const id = body.readUInt8(i++);
    if (seen.has(id)) return false;
    seen.add(id);
    if (id === 0x27 || id === 0x11) {
      if (i + 4 > body.length) return false;
      const limit = body.readUInt32BE(i);
      if (id === 0x27 ? limit < required : limit !== 0) return false;
      i += 4;
    } else if (id === 0x21 || id === 0x22 || id === 0x13) {
      if (i + 2 > body.length) return false;
      const value = body.readUInt16BE(i);
      if (
        (id === 0x21 && value === 0) ||
        (id === 0x13 && value !== 0 && value <= idleSeconds)
      )
        return false;
      i += 2;
    } else if ([0x24, 0x25, 0x28, 0x29, 0x2a].includes(id)) {
      if (i === body.length) return false;
      const value = body.readUInt8(i++);
      if (
        value > 1 ||
        ((id === 0x24 || (needsRetention && id === 0x25)) && value !== 1)
      )
        return false;
    } else return false;
  }
  return true;
}

/** Only canonical one- or two-octet integers fit the 1 KiB inbound limit. */
function boundedLength(bytes: Buffer, offset: number) {
  const first = bytes.readUInt8(offset);
  if (first < 128) return { size: first, start: offset + 1 };
  const second = bytes[offset + 1];
  if (!second || second >= 128) return undefined;
  return { size: (first & 127) + second * 128, start: offset + 2 };
}

/** Validate and discard MQTT 5 §3.4.2 diagnostic strings without exposing private text. */
function ackProperties(body: Buffer) {
  if (body.length === 3) return true;
  const length = boundedLength(body, 3);
  if (!length || length.start + length.size !== body.length) return false;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let index = length.start;
  let reason = false;
  while (index < body.length) {
    const id = body.readUInt8(index++);
    if (id === 0x1f && !reason) reason = true;
    else if (id !== 0x26) return false;
    for (let count = id === 0x26 ? 2 : 1; count > 0; count--) {
      if (index + 2 > body.length) return false;
      const size = body.readUInt16BE(index);
      index += 2;
      if (index + size > body.length) return false;
      const value = body.subarray(index, index + size);
      if (value.includes(0)) return false;
      try {
        decoder.decode(value);
      } catch {
        return false;
      }
      index += size;
    }
  }
  return true;
}

/** MQTT 5 permits omission of success and a zero property length. */
function brokerAck(
  body: Buffer,
  v5: boolean,
  packetId: number,
): MqttResult["puback"] {
  if (body[0] !== 0 || body[1] !== packetId) return "none";
  if (body.length === 2) return "accepted";
  if (!v5 || !ackProperties(body)) return "none";
  if (body[2] === 0) return "accepted";
  if (body[2] === 0x10) return "unmatched";
  return [0x80, 0x83, 0x87, 0x90, 0x91, 0x97, 0x99].includes(body.readUInt8(2))
    ? "rejected"
    : "none";
}

/** Run one bounded connection. Only session validation can authorize a receipt. */
export async function exchangeMqtt(
  target: MqttTarget,
  attempt: MqttAttempt,
): Promise<MqttResult> {
  const { signal, timeoutMs, payload } = attempt;
  if (
    signal.aborted ||
    !Number.isInteger(attempt.packetId) ||
    attempt.packetId < 2 ||
    attempt.packetId > 7 ||
    !(timeoutMs > 0 && timeoutMs <= 10000) ||
    payload.length > 54 ||
    payload.length < 23
  )
    return { puback: "none", received: false };
  return exchange(target, attempt, gatewayProfile);
}

/** Send only the commissioned boot record, in a clean session with a fresh ack grant. */
export async function exchangeCanRover(
  target: MqttTarget,
  attempt: MqttAttempt,
): Promise<MqttResult> {
  if (
    attempt.signal.aborted ||
    attempt.packetId !== 2 ||
    !(attempt.timeoutMs > 0 && attempt.timeoutMs <= 30000) ||
    attempt.payload.toString("hex") !== canRoverBoot.record
  )
    return { puback: "none", received: false };
  return exchange(target, attempt, bootProfile);
}

/** Never let a profile select a host, downgrade TLS or outlive its socket. */
function brokerSocket({ ca, cert, key, port }: MqttTarget) {
  return Effect.acquireRelease(
    Effect.try(() => {
      const socket = connect({
        host: "127.0.0.1",
        servername: "localhost",
        port,
        ca,
        cert,
        key,
        rejectUnauthorized: true,
      });
      const closed = new Promise<void>((resolve) =>
        socket.once("close", () => resolve()),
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

/** Keep TLS resources and framing common to both closed profiles. */
async function exchange(
  target: MqttTarget,
  attempt: MqttAttempt,
  profile: Profile,
): Promise<MqttResult> {
  const result: MqttResult = { puback: "none", received: false };
  const v5 = target.version === "5.0";
  const send = requests(v5, attempt.payload, attempt.packetId, profile);
  const program = Effect.gen(function* () {
    const { socket } = yield* brokerSocket(target);
    return yield* Effect.promise(() =>
      converse(socket, attempt, send, v5, result),
    );
  }).pipe(
    Effect.scoped,
    Effect.catch(() => Effect.succeed(result)),
  );
  return Effect.runPromise(program);
}

/** Settle once, including when a receipt callback cancels its own attempt. */
function converse(
  socket: TLSSocket,
  attempt: MqttAttempt,
  send: ReturnType<typeof requests>,
  v5: boolean,
  result: MqttResult,
) {
  const { signal, timeoutMs } = attempt;
  const canRover = send.profile === bootProfile;
  return new Promise<MqttResult>((resolve) => {
    let finished = false;
    let step: "connect" | "subscribe" | "publish" = "connect";
    let pending = Buffer.alloc(0);
    const timer = setTimeout(finish, timeoutMs);
    let receiptTimer: ReturnType<typeof setTimeout> | undefined;
    let receiptAckFlushed = false;

    /** Retire the epoch before resolving so late bytes cannot affect retries. */
    function finish() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(receiptTimer);
      signal.removeEventListener("abort", finish);
      resolve({ ...result });
    }

    /** Acknowledge a QoS 1 delivery independently of whether it transfers custody. */
    function receiveBootReceipt(header: number, body: Buffer) {
      if (header === 0x30 || header === 0x31) return;
      if ((header & 0xf6) !== 0x32 || body.length < 2) return finish();
      const offset = 2 + body.readUInt16BE(0);
      if (
        offset + 2 > body.length ||
        body.readUInt16BE(offset) === 0 ||
        (v5 && body[offset + 2] !== 0)
      )
        return finish();
      const eligible =
        !result.received &&
        (header & 1) === 0 &&
        body.subarray(0, offset).equals(field(canRoverAck));
      const match =
        eligible &&
        attempt.matchesReceipt(
          canRoverAck,
          body.subarray(offset + (v5 ? 3 : 2)),
        );
      if (finished) return;
      if (match) result.received = true;
      socket.write(packet(0x40, body.subarray(offset, offset + 2)), () => {
        if (!match) return;
        receiptAckFlushed = true;
        if (result.puback !== "none") finish();
      });
    }

    /** Consume complete packets in order even when TLS records split or coalesce them. */
    function accept(header: number, body: Buffer) {
      if (step === "connect") {
        if (
          header !== 0x20 ||
          !negotiated(
            body,
            v5,
            Math.max(send.subscribe.length, send.publish.length),
            send.profile.maxIdleSeconds,
          )
        )
          return finish();
        step = "subscribe";
        socket.write(send.subscribe);
      } else if (step === "subscribe") {
        if (
          header !== 0x90 ||
          !body.equals(Buffer.from(v5 ? [0, 1, 0, 1] : [0, 1, 1]))
        )
          return finish();
        step = "publish";

        // Neither unrelated deliveries nor PUBACK extend the 120 s receipt deadline.
        if (canRover) {
          timer.refresh();
          receiptTimer = setTimeout(finish, bootProfile.maxIdleSeconds * 1000);
        }
        socket.write(send.publish);
      } else if (header === 0x40 && result.puback === "none") {
        result.puback = brokerAck(body, v5, attempt.packetId);
        if (canRover) {
          if (result.puback === "none" || receiptAckFlushed) return finish();
          clearTimeout(timer);
        } else if (result.puback !== "accepted") return finish();
      } else if (canRover) {
        receiveBootReceipt(header, body);
      } else {
        const name = field(mqttReceipt);
        const offset = name.length;
        if (
          (header !== 0x32 && header !== 0x3a) ||
          body.length !== offset + (v5 ? 53 : 52) ||
          !body.subarray(0, offset).equals(name) ||
          body.readUInt16BE(offset) === 0 ||
          (v5 && body[offset + 2] !== 0) ||
          !attempt.matchesReceipt(mqttReceipt, body.subarray(-50))
        )
          return finish();
        if (finished) return;
        result.received = true;
        socket.end(packet(0x40, body.subarray(offset, offset + 2)), finish);
      }
    }

    signal.addEventListener("abort", finish, { once: true });
    socket.once("error", finish).once("close", finish);
    if (signal.aborted) return finish();

    /** Contain synchronous TLS writes and caller exceptions inside the attempt. */
    function guarded<T>(callback: (value: T) => void) {
      return (value: T) => {
        if (finished) return;
        try {
          callback(value);
        } catch {
          finish();
        }
      };
    }
    socket.once(
      "secureConnect",
      guarded(() => socket.write(send.connect)),
    );
    socket.on(
      "data",
      guarded((bytes: Buffer) => {
        pending = Buffer.concat([pending, bytes]);
        while (
          !finished &&
          !socket.destroyed &&
          (!result.received || (canRover && result.puback === "none")) &&
          pending.length >= 2
        ) {
          if (pending.readUInt8(1) >= 128) {
            if (
              step !== "publish" ||
              (!canRover && (!v5 || pending[0] !== 0x40))
            )
              return finish();
            if (pending.length < 3) return;
          }
          const length = boundedLength(pending, 1);
          if (!length || length.start + length.size > 1024) return finish();
          const end = length.start + length.size;
          if (pending.length < end) return;

          // Bytes already buffered with a handshake reply cannot acknowledge
          // the next request, which has not yet been sent.
          if (step !== "publish" && pending.length !== end) return finish();
          accept(pending.readUInt8(0), pending.subarray(length.start, end));
          pending = pending.subarray(end);
        }
      }),
    );
  });
}

// Only socket reads, closure and rejected peer packets represent an interrupted run.
const interrupted = Symbol("mqtt-interrupted");

/** One granted clean session. A failed transfer ends the whole disposable run. */
export async function exchangeQualification(
  target: MqttTarget,
  attempt: QualificationAttempt,
) {
  if (
    attempt.signal.aborted ||
    !attempt.will.length ||
    attempt.will.length > 255
  )
    return false;
  let failure: { error: unknown } | undefined;
  const program = Effect.gen(function* () {
    const { socket } = yield* brokerSocket(target);
    return yield* Effect.promise(async () => {
      try {
        return await qualify(socket, target.version === "5.0", attempt);
      } catch (error) {
        if (error !== interrupted) failure = { error };
        return false;
      }
    });
  }).pipe(
    Effect.scoped,
    Effect.catch(() => Effect.succeed(false)),
  );
  const result = await Effect.runPromise(program);
  if (failure) throw failure.error;
  return result;
}

/** Read one bounded packet at a time, retaining only the remainder of this TLS chunk. */
function packetChannel(socket: TLSSocket) {
  const input = socket[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);

  /** Reject any locally buffered reply that preceded the next request. */
  function write(bytes: Buffer) {
    if (pending.length || socket.destroyed) throw interrupted;
    socket.write(bytes);
  }

  /** Reject malformed lengths before waiting for a peer-controlled body size. */
  async function read() {
    for (;;) {
      if (
        pending.length >= 2 &&
        (pending.readUInt8(1) < 128 || pending.length >= 3)
      ) {
        const length = boundedLength(pending, 1);
        if (!length || length.start + length.size > 1024) throw interrupted;
        const end = length.start + length.size;
        if (pending.length >= end) {
          const header = pending.readUInt8(0);
          const body = pending.subarray(length.start, end);
          pending = pending.subarray(end);
          return { header, body };
        }
      }
      const chunk = await input.next().catch(() => {
        throw interrupted;
      });
      if (chunk.done) throw interrupted;
      pending = Buffer.concat([pending, chunk.value]);
    }
  }

  /** A failed end callback can precede error and close. Only finish proves the local flush. */
  function disconnect() {
    if (pending.length || socket.destroyed) return false;
    return new Promise<boolean>((resolve) => {
      socket.once("close", () => resolve(false));
      socket.once("finish", () => resolve(socket.writableFinished));
      socket.end(packet(0xe0));
    });
  }
  return { write, read, disconnect };
}

/** Restrict this adapter to the commissioned device channels and metadata limits. */
function permitted({
  topic,
  payload,
  qos,
  retain,
  confirm,
}: QualificationPublication) {
  if (
    !topic.startsWith(canRoverPrefix) ||
    !payload.length ||
    payload.length > 960
  )
    return false;
  const suffix = topic.slice(canRoverPrefix.length);
  if (retain)
    return qos === 1 && !confirm && (suffix === "meta" || suffix === "status");
  if (qos === 0) return !confirm && suffix === "tlm/live";
  return (
    qos === 1 &&
    !!confirm &&
    ["tlm/live", "tlm/hist", "evt", "diag", "alm"].includes(suffix)
  );
}

/**
 * OASIS MQTT §3.1–3.4, §3.8. Require the exact clean grant before even
 * metadata. Serialize one publisher slot and acknowledge eligible inbound
 * packets separately. Neither direction extends the other deadline.
 */
async function qualify(
  socket: TLSSocket,
  v5: boolean,
  { signal, will, frames }: QualificationAttempt,
) {
  const { write, read, disconnect } = packetChannel(socket);
  const close = () => {
    socket.destroy();
  };
  let timer = setTimeout(close, 30000);
  let receiptTimer: ReturnType<typeof setTimeout> | undefined;
  signal.addEventListener("abort", close, { once: true });
  socket.on("error", close);
  try {
    if (signal.aborted) return false;
    const start = handshake(v5, bootProfile, will);
    write(start.connect);
    const connack = await read();
    if (
      connack.header !== 0x20 ||
      !negotiated(connack.body, v5, 1024, 120, true)
    )
      return false;
    write(start.subscribe);
    const grant = await read();
    if (
      grant.header !== 0x90 ||
      !grant.body.equals(Buffer.from(v5 ? [0, 1, 0, 1] : [0, 1, 1]))
    )
      return false;
    let id = 1;
    let count = 0;
    for (const frame of frames) {
      if (
        signal.aborted ||
        socket.destroyed ||
        ++count > 12 ||
        !permitted(frame)
      )
        return false;
      const { topic, qos, retain, payload, confirm } = frame;
      const packetId = qos === 1 ? Buffer.of(0, ++id) : Buffer.alloc(0);
      write(
        packet(
          0x30 | (qos << 1) | Number(retain),
          field(topic),
          packetId,
          v5 ? Buffer.of(0) : Buffer.alloc(0),
          payload,
        ),
      );
      if (!qos) continue;
      clearTimeout(timer);
      timer = setTimeout(close, 30000);
      let broker = false;
      let received = !confirm;
      let quarantined = false;
      if (confirm) receiptTimer = setTimeout(close, 120000);
      while (!broker || !received) {
        const { header, body } = await read();
        if (header === 0x40) {
          if (broker || brokerAck(body, v5, id) !== "accepted") return false;
          broker = true;
          clearTimeout(timer);
          continue;
        }
        const offset = field(canRoverAck).length;
        if (
          !confirm ||
          received ||
          (header !== 0x32 && header !== 0x3a) ||
          !body.subarray(0, offset).equals(field(canRoverAck)) ||
          body.length < offset + 2 ||
          body.readUInt16BE(offset) === 0 ||
          (v5 && body[offset + 2] !== 0)
        )
          return false;
        const outcome = confirm(body.subarray(offset + (v5 ? 3 : 2)));
        const acknowledged = await new Promise<boolean>((resolve) => {
          socket.write(
            packet(0x40, body.subarray(offset, offset + 2)),
            (error) => resolve(!error),
          );
        });
        if (!acknowledged || !outcome) return false;
        quarantined = outcome === "quarantined";
        received = true;
        clearTimeout(receiptTimer);
      }

      // Even quarantine must finish the independent publisher PUBACK exchange.
      if (quarantined) return false;
    }
    timer = setTimeout(close, 30000);
    return (await disconnect()) && !signal.aborted;
  } finally {
    clearTimeout(timer);
    clearTimeout(receiptTimer);
    signal.removeEventListener("abort", close);
  }
}
