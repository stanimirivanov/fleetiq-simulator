import { crc16Arc } from "./codec8.ts";

/** Wrap complete item bodies in one rc.3 packet. Only the CRC algorithm is shared with AVL. */
export function encodeFleetIqPacket(
  type: number,
  items: readonly Buffer[],
): Buffer {
  if (items.length < 1 || items.length > 16)
    throw new RangeError("FleetIQ count");
  if (
    items.some(
      (item) => !Buffer.isBuffer(item) || !item.length || item.length > 1024,
    )
  )
    throw new RangeError("FleetIQ item size");
  const length = items.reduce((sum, item) => sum + 2 + item.length, 5);
  if (length > 1268) throw new RangeError("FleetIQ packet size");
  if (!decodeItems(type, items)) throw new RangeError("FleetIQ packet items");
  const bytes = Buffer.alloc(length + 12);
  bytes.writeUInt32BE(length, 4);
  bytes.set([0xf1, 2, type, items.length], 8);
  let at = 12;
  for (const item of items) {
    bytes.writeUInt16BE(item.length, at);
    bytes.set(item, at + 2);
    at += 2 + item.length;
  }
  bytes[at] = items.length;
  bytes.writeUInt32BE(crc16Arc(bytes.subarray(8, at + 1)), at + 1);
  return bytes;
}

/** The ten bytes that a queue reset acknowledgement must echo (§3.4). */
type Reset = { queue: 0 | 1; reason: number; boot: number; firstSequence: 0 };

/** A §5.1 outcome. Only the live session can decide if this exact copy is outstanding. */
export type FleetIqReceipt = {
  queue: 0 | 1;
  boot: number;
  sequence: number;
  outcome: 0 | 1;
  digest: Buffer;
};

/** Baseline controls carry no session state. The caller owns phase and direction. */
export type FleetIqPacket =
  | { type: "receipt"; entries: FleetIqReceipt[] }
  | { type: "telemetry" | "event"; records: Buffer[] }
  | (Reset & { type: "queue_reset" })
  | (Reset & { type: "queue_reset_ack"; status: 0 | 1 | 2 })
  | { type: "hello"; deviceId: string }
  | { type: "welcome"; accepted: boolean }
  | { type: "ping" | "pong"; token: Buffer };

/** A partial prefix stays with the caller. A malformed prefix terminates the stream. */
export type FleetIqRead =
  | { kind: "need_more" }
  | { kind: "close_without_receipt" }
  | { kind: "packet"; consumed: number; packet: FleetIqPacket };

/** Validate the entire receipt before making any one entry visible (§5.3). */
function receipt(items: readonly Buffer[]): FleetIqPacket | undefined {
  const entries: FleetIqReceipt[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item.length !== 26) return;
    const queue = item[0],
      boot = item.readUInt32BE(1),
      sequence = item.readUInt32BE(5),
      outcome = item[9];
    if (
      (queue !== 0 && queue !== 1) ||
      !boot ||
      (outcome !== 0 && outcome !== 1)
    )
      return;
    const key = item.toString("hex", 0, 9);
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({
      queue,
      boot,
      sequence,
      outcome,
      digest: item.subarray(10),
    });
  }
  return { type: "receipt", entries };
}

/** Interpret a complete group of bounded item bodies. */
function decodeItems(
  type: number,
  items: readonly Buffer[],
): FleetIqPacket | undefined {
  if (type === 0x20) return receipt(items);
  if (type === 0x10 || type === 0x11) {
    const queue = type === 0x10 ? 1 : 0;
    const seen = new Set<bigint>();
    for (const body of items) {
      if (body.length < 12 || body[0] !== queue || body.readUInt32BE(4) === 0)
        return;

      // In a single-type packet all records share one queue. Boot and sequence are adjacent.
      const identity = body.readBigUInt64BE(4);
      if (seen.has(identity)) return;
      seen.add(identity);
    }
    return {
      type: queue ? "telemetry" : "event",
      records: items.slice(),
    };
  }
  const [item] = items;
  if (!item || items.length !== 1) return;
  switch (type) {
    case 1: {
      const deviceId = item.toString("latin1");
      if (/^[A-Z0-9][A-Z0-9-]{2,31}$/.test(deviceId))
        return { type: "hello", deviceId };
      return;
    }
    case 2:
      if (item.length === 1 && item.readUInt8() <= 1)
        return { type: "welcome", accepted: item[0] === 0 };
      return;
    case 3:
    case 4:
      if (item.length === 4)
        return { type: type === 3 ? "ping" : "pong", token: item };
      return;
    case 5:
    case 6: {
      if (item.length !== (type === 5 ? 10 : 11)) return;
      const queue = item[0],
        reason = item.readUInt8(1),
        boot = item.readUInt32BE(2);
      if (
        (queue !== 0 && queue !== 1) ||
        reason > 5 ||
        !boot ||
        item.readUInt32BE(6) !== 0
      )
        return;
      const reset: Reset = { queue, reason, boot, firstSequence: 0 };
      if (type === 5) return { type: "queue_reset", ...reset };
      const status = item[10];
      if (status === 0 || status === 1 || status === 2)
        return { type: "queue_reset_ack", ...reset, status };
    }
  }
}

const close = Object.freeze({ kind: "close_without_receipt" } as const);

/** Read one bounded prefix (§2.1). Never scan past a bad frame or retain the receive buffer. */
export function readFleetIqPacket(input: Buffer): FleetIqRead {
  if (input.length < 8) return { kind: "need_more" };
  const length = input.readUInt32BE(4);
  if (input.readUInt32BE() !== 0 || length < 8 || length > 1268) return close;
  const consumed = length + 12;
  if (input.length < consumed) return { kind: "need_more" };
  const end = length + 7;
  const count = input.readUInt8(11);
  if (
    input[8] !== 0xf1 ||
    input[9] !== 2 ||
    count === 0 ||
    count > 16 ||
    input[end] !== count ||
    input.readUInt32BE(end + 1) !== crc16Arc(input.subarray(8, end + 1))
  )
    return close;
  let at = 12;
  const items: Buffer[] = [];
  for (let i = 0; i < count; i++) {
    if (at + 2 > end) return close;
    const size = input.readUInt16BE(at);
    at += 2;
    if (!size || size > 1024 || at + size > end) return close;
    items.push(Buffer.from(input.subarray(at, at + size)));
    at += size;
  }
  if (at !== end) return close;
  const packet = decodeItems(input.readUInt8(10), items);
  return packet ? { kind: "packet", consumed, packet } : close;
}
