import { connect, type TLSSocket } from "node:tls";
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
 * OASIS MQTT §3.1, §3.8, §3.3. Each clean exchange owns IDs 1 and 2.
 * Expiry defaults to zero. Keepalive exceeds the entire ten-second attempt.
 * MQTT 5 advertises one inbound exchange and a 1 KiB total packet limit.
 * Retain As Published preserves the flag for rejection at the gateway.
 */
function requests(v5: boolean, payload: Buffer) {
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
      Buffer.from([0, 2]),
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

/** MQTT 5 permits omission of success and a zero property length. */
function brokerAck(body: Buffer, v5: boolean): MqttResult["puback"] {
  if (body[0] !== 0 || body[1] !== 2) return "none";
  if (body.length === 2) return "accepted";
  if (!v5 || body.length > 4 || (body.length === 4 && body[3] !== 0))
    return "none";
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
    !(timeoutMs > 0 && timeoutMs <= 10000) ||
    payload.length > 54 ||
    payload.length < 23
  )
    return result;
  const { version, ca, cert, key, port } = target;
  const v5 = version === "5.0";
  const send = requests(v5, payload);
  let socket: TLSSocket;
  try {
    socket = connect({
      host: "127.0.0.1",
      servername: "localhost",
      port,
      ca,
      cert,
      key,
      rejectUnauthorized: true,
    });
  } catch {
    return result;
  }
  return new Promise((resolve) => {
    let step: "connect" | "subscribe" | "publish" = "connect";
    let pending = Buffer.alloc(0);
    const timer = setTimeout(finish, timeoutMs);

    /** Retire the epoch before resolving so late bytes cannot affect retries. */
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      socket.destroy();
      resolve(result);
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
        result.puback = brokerAck(body, v5);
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
        result.received = true;
        socket.end(packet(0x40, body.subarray(offset, offset + 2)), finish);
      }
    }

    signal.addEventListener("abort", finish, { once: true });
    socket.once("error", finish).once("close", finish);
    socket.once("secureConnect", () => socket.write(send.connect));
    socket.on("data", (bytes: Buffer) => {
      pending = Buffer.concat([pending, bytes]);
      while (!socket.destroyed && !result.received && pending.length >= 2) {
        const length = pending.readUInt8(1);

        // Every admitted packet fits the one-octet profile, below the 1 KiB ceiling.
        if (length > 127) return finish();
        if (pending.length < length + 2) return;

        // Bytes already buffered with a handshake reply cannot acknowledge
        // the next request, which has not yet been sent.
        if (step !== "publish" && pending.length !== length + 2)
          return finish();
        accept(pending.readUInt8(0), pending.subarray(2, length + 2));
        pending = pending.subarray(length + 2);
      }
    });
  });
}
