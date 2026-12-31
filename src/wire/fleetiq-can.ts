/** One data frame with the raw flags and actual payload width from rc.3 §4.2. */
export type CanSample = {
  id: number;
  offsetMs: number;
  observed: number;
  flags: number;
  data: Buffer;
};

/** A source slot applies to all samples of one physical bus. */
export type CanGroup = {
  bus: 0 | 1;
  slot: number;
  samples: readonly CanSample[];
};

/** A CAN-only TELEMETRY body. Clock 0 uses uptime and an unknown clock age. */
export type CanRecord = {
  boot: number;
  sequence: number;
  priority: 0 | 1 | 2;
  clock: 0 | 1 | 2;
  baseMs: bigint;
  clockAgeSeconds: number;
  groups: readonly CanGroup[];
};

const maxTime = (1n << 64n) - 1n;
const fdWidths = new Set([12, 16, 20, 24, 32, 48, 64]);

function uint(value: number, max: number, min = 0) {
  return Number.isInteger(value) && value >= min && value <= max;
}

/** Check actual payload width and the distinction between unknown and known-zero FD status. */
function validSample(sample: CanSample, baseMs: bigint) {
  const { flags, data } = sample;
  const fd = (flags & 2) !== 0;
  return (
    uint(flags, 255) &&
    !(flags & 0x88) &&
    (fd ? !!(flags & 0x40) || !(flags & 0x30) : !(flags & 0x70)) &&
    uint(sample.id, flags & 1 ? 0x1fffffff : 0x7ff) &&
    uint(sample.observed, 65535, 1) &&
    uint(sample.offsetMs, 0xffffffff) &&
    baseMs + BigInt(sample.offsetMs) <= maxTime &&
    Buffer.isBuffer(data) &&
    (data.length <= 8 || (fd && fdWidths.has(data.length)))
  );
}

/** Validate before allocation. The base is the oldest sample across both groups. */
function recordSize(record: CanRecord) {
  if (
    !uint(record.groups.length, 2, 1) ||
    !uint(record.priority, 2) ||
    !uint(record.clock, 2) ||
    !uint(record.boot, 0xffffffff, 1) ||
    !uint(record.sequence, 0xffffffff) ||
    typeof record.baseMs !== "bigint" ||
    record.baseMs < 0n ||
    !uint(record.clockAgeSeconds, 0xffffffff) ||
    (record.clock === 0 && record.clockAgeSeconds !== 0xffffffff)
  )
    return;
  const buses = new Set<number>();
  let size = 24;
  let hasBase = false;
  for (const group of record.groups) {
    if (
      !uint(group.bus, 1) ||
      buses.has(group.bus) ||
      !uint(group.slot, 255, 1) ||
      !uint(group.samples.length, 255, 1)
    )
      return;
    buses.add(group.bus);
    size += 6;
    for (const sample of group.samples) {
      if (!validSample(sample, record.baseMs)) return;
      hasBase ||= sample.offsetMs === 0;
      size += 12 + sample.data.length;
      if (size > 1024) return;
    }
  }
  if (!hasBase) return;
  return size;
}

/** Encode one original item body so that later retries can reuse its exact bytes. */
export function encodeCanRecord(record: CanRecord): Buffer {
  const size = recordSize(record);
  if (size === undefined) throw new RangeError("FleetIQ CAN record");
  const body = Buffer.alloc(size);
  body.set([1, record.priority, record.clock, record.groups.length]);
  body.writeUInt32BE(record.boot, 4);
  body.writeUInt32BE(record.sequence, 8);
  body.writeBigUInt64BE(record.baseMs, 12);
  body.writeUInt32BE(record.clockAgeSeconds, 20);
  let at = 24;
  for (const group of record.groups) {
    const start = at;
    body.set([3, 0, 0, group.bus, group.slot, group.samples.length], at);
    at += 6;
    for (const sample of group.samples) {
      body.writeUInt32BE(sample.id, at);
      body.writeUInt32BE(sample.offsetMs, at + 4);
      body.writeUInt16BE(sample.observed, at + 8);
      body[at + 10] = sample.flags;
      body[at + 11] = sample.data.length;
      body.set(sample.data, at + 12);
      at += 12 + sample.data.length;
    }
    body.writeUInt16BE(at - start - 3, start + 1);
  }
  return body;
}

/** Read a bounded tag 03 value. A sample must fit entirely inside its group. */
function readGroup(value: Buffer): CanGroup | undefined {
  const bus = value[0];
  if (value.length < 3 || (bus !== 0 && bus !== 1)) return;
  const samples: CanSample[] = [];
  let at = 3;
  while (at < value.length) {
    if (at + 12 > value.length) return;
    const end = at + 12 + value.readUInt8(at + 11);
    if (end > value.length) return;
    samples.push({
      id: value.readUInt32BE(at),
      offsetMs: value.readUInt32BE(at + 4),
      observed: value.readUInt16BE(at + 8),
      flags: value.readUInt8(at + 10),
      data: Buffer.from(value.subarray(at + 12, end)),
    });
    at = end;
  }
  if (samples.length !== value[2]) return;
  return { bus, slot: value.readUInt8(1), samples };
}

function isCode(value: number | undefined): value is 0 | 1 | 2 {
  return value === 0 || value === 1 || value === 2;
}

/**
 * Read a CAN-only body. A malformed item or any other element returns undefined.
 * Keep the original bytes for receipts and for readers of other record profiles.
 */
export function readCanRecord(body: Buffer): CanRecord | undefined {
  const priority = body[1],
    clock = body[2];
  if (
    body.length < 24 ||
    body.length > 1024 ||
    body[0] !== 1 ||
    !isCode(priority) ||
    !isCode(clock)
  )
    return;
  const groups: CanGroup[] = [];
  let at = 24;
  while (at < body.length) {
    if (at + 3 > body.length || body[at] !== 3 || groups.length === 2) return;
    const end = at + 3 + body.readUInt16BE(at + 1);
    if (end > body.length) return;
    const group = readGroup(body.subarray(at + 3, end));
    if (!group) return;
    groups.push(group);
    at = end;
  }
  if (groups.length !== body[3]) return;
  const record = {
    boot: body.readUInt32BE(4),
    sequence: body.readUInt32BE(8),
    priority,
    clock,
    baseMs: body.readBigUInt64BE(12),
    clockAgeSeconds: body.readUInt32BE(20),
    groups,
  };
  return recordSize(record) === body.length ? record : undefined;
}
