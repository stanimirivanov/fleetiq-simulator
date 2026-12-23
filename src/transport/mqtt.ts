import { connect, type TLSSocket } from "node:tls";
import { Effect } from "effect";
import type { MqttAttempt, MqttResult } from "../session/mqtt.ts";
import { mqttClientId, mqttReceipt, mqttUplink } from "../wire/mqtt.ts";

/** Private PEM material for one explicitly selected loopback test broker. */
export type MqttTarget = {
  version: "3.1.1" | "5.0";
  port: number;
  ca: string;
  cert: string;
  key: string;
};

/** All outbound profile packets have a single octet Remaining Length. */
function packet(header: number, ...fields: Buffer[]) {
  const body = Buffer.concat(fields);
  if (body.length > 127) throw new Error("mqtt-packet");
  return Buffer.concat([Buffer.from([header, body.length]), body]);
}

const field = (s: string) =>
  Buffer.concat([Buffer.from([0, s.length]), Buffer.from(s)]);

/**
 * OASIS MQTT §3.1, §3.8, §3.3. Subscribe with ID 1 and publish with the durable attempt’s fresh ID.
 * Expiry defaults to zero. Keepalive exceeds the entire ten-second attempt.
 * MQTT 5 advertises one inbound exchange and a 1 KiB total packet limit.
 * Retain As Published preserves the flag for rejection at the gateway.
 */
function requests(v5: boolean, payload: Buffer, packetId: number) {
  const properties = Buffer.from(v5 ? [8, 0x21, 0, 1, 0x27, 0, 0, 4, 0] : []);
  const empty = Buffer.from(v5 ? [0] : []);
  return {
    connect: packet(
      0x10,
      field("MQTT"),
      Buffer.from([v5 ? 5 : 4, 2, 0, 30]),
      properties,
      field(mqttClientId),
    ),
    subscribe: packet(
      0x82,
      Buffer.from([0, 1]),
      empty,
      field(mqttReceipt),
      Buffer.from([v5 ? 9 : 1]),
    ),
    publish: packet(
      0x32,
      field(mqttUplink),
      Buffer.from([0, packetId]),
      empty,
      payload,
    ),
  };
}

/** Admit only clean, successful sessions with understood, nonduplicated limits. */
function negotiated(body: Buffer, v5: boolean, required: number) {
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
        (id === 0x13 && value !== 0 && value <= 10)
      )
        return false;
      i += 2;
    } else if ([0x24, 0x25, 0x28, 0x29, 0x2a].includes(id)) {
      if (i === body.length) return false;
      const value = body.readUInt8(i++);
      if (value > 1 || (id === 0x24 && value !== 1)) return false;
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
  const result: MqttResult = { puback: "none", received: false };
  if (
    signal.aborted ||
    !Number.isInteger(attempt.packetId) ||
    attempt.packetId < 2 ||
    attempt.packetId > 7 ||
    !(timeoutMs > 0 && timeoutMs <= 10000) ||
    payload.length > 54 ||
    payload.length < 23
  )
    return result;
  const { version, ca, cert, key, port } = target;
  const v5 = version === "5.0";
  const send = requests(v5, payload, attempt.packetId);
  const program = Effect.gen(function* () {
    const { socket } = yield* Effect.acquireRelease(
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
  return new Promise<MqttResult>((resolve) => {
    let finished = false;
    let step: "connect" | "subscribe" | "publish" = "connect";
    let pending = Buffer.alloc(0);
    const timer = setTimeout(finish, timeoutMs);

    /** Retire the epoch before resolving so late bytes cannot affect retries. */
    function finish() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve({ ...result });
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
        socket.write(send.publish);
      } else if (header === 0x40 && result.puback === "none") {
        result.puback = brokerAck(body, v5, attempt.packetId);
        if (result.puback !== "accepted") return finish();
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
          !result.received &&
          pending.length >= 2
        ) {
          if (pending.readUInt8(1) >= 128) {
            if (!v5 || step !== "publish" || pending[0] !== 0x40)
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
