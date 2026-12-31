import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  type CanSample,
  encodeCanRecord,
  readCanRecord,
} from "../../src/wire/fleetiq-can.ts";
import {
  encodeFleetIqPacket,
  readFleetIqPacket,
} from "../../src/wire/fleetiq-tcp.ts";
import {
  compatibility,
  delivery,
  fixtureFrame,
  referenceCrc,
  reset,
  seal,
  vector,
} from "../support/wire/fleetiq-tcp.ts";

// FleetIQ TCP rc.3 §2.3. Equal numeric IDs on two buses with different frame formats.
const twoBuses = {
  boot: 7,
  sequence: 42,
  priority: 0,
  clock: 1,
  baseMs: 1700000000000n,
  clockAgeSeconds: 2,
  groups: [
    {
      bus: 0,
      slot: 1,
      samples: [
        {
          id: 0x301,
          offsetMs: 0,
          observed: 500,
          flags: 0,
          data: Buffer.from("13f8fe57a24300ff", "hex"),
        },
      ],
    },
    {
      bus: 1,
      slot: 2,
      samples: [
        {
          id: 0x301,
          offsetMs: 5,
          observed: 1,
          flags: 0x53,
          data: Buffer.from("000102030405060708090a0b", "hex"),
        },
      ],
    },
  ],
} as const;

test("encodes both CAN groups in one rc.3 record byte for byte", () => {
  const record = encodeCanRecord(twoBuses);
  assert.deepEqual(encodeFleetIqPacket(0x10, [record]), vector("two_buses"));
});

test("rejects unrepresentable CAN values without truncation or padding", () => {
  const group = twoBuses.groups[0];
  const sample = group.samples[0];
  const change = (patch: Partial<CanSample>) =>
    encodeCanRecord({
      ...twoBuses,
      groups: [{ ...group, samples: [{ ...sample, ...patch }] }],
    });
  for (const patch of [
    { id: 0x800 },
    { id: 0x20000000, flags: 1 },
    { id: -1 },
    { observed: 0 },
    { observed: 1.5 },
    { observed: 65536 },
    { offsetMs: 1 },
    { flags: 0x80 },
    { flags: 0x08 },
    { flags: 0x40 },
    { flags: 0x22 },
    { flags: 0x12 },
    { data: Buffer.alloc(9) },
    { data: Buffer.alloc(12) },
    { flags: 2, data: Buffer.alloc(9) },
  ])
    assert.throws(() => change(patch), RangeError);
  for (const width of [0, 1, 8, 12, 16, 20, 24, 32, 48, 64]) {
    const data = Buffer.alloc(width);
    const body = change({ flags: 0x72, data });
    assert.equal(body.length, 42 + width);
  }
  for (const groups of [
    [],
    [group, group],
    [{ ...group, slot: 0 }],
    [{ ...group, samples: [] }],
    [{ ...group, samples: Array(50).fill(sample) }],
  ])
    assert.throws(() => encodeCanRecord({ ...twoBuses, groups }), RangeError);
  for (const patch of [
    { boot: 0 },
    { sequence: -1 },
    { baseMs: (1n << 64n) - 1n },
    { clock: 0 as const },
  ])
    assert.throws(() => encodeCanRecord({ ...twoBuses, ...patch }), RangeError);
});

function packet(bytes: Buffer) {
  const result = readFleetIqPacket(bytes);
  assert.equal(result.kind, "packet");
  assert.equal(result.consumed, bytes.length);
  return result.packet;
}

test("reads HELLO, WELCOME and keepalive controls at every TCP split", () => {
  for (const name of ["hello", "welcome", "refused", "ping", "pong"]) {
    const bytes = vector(name);
    for (let n = 0; n < bytes.length; n++)
      assert.equal(readFleetIqPacket(bytes.subarray(0, n)).kind, "need_more");
    assert.deepEqual(
      encodeFleetIqPacket(bytes.readUInt8(10), [bytes.subarray(14, -5)]),
      bytes,
    );
  }
  assert.deepEqual(packet(vector("hello")), {
    type: "hello",
    deviceId: "CR1-000017",
  });
  assert.deepEqual(packet(vector("welcome")), {
    type: "welcome",
    accepted: true,
  });
  assert.deepEqual(packet(vector("refused")), {
    type: "welcome",
    accepted: false,
  });
  for (const type of ["ping", "pong"])
    assert.deepEqual(packet(vector(type)), {
      type,
      token: vector("ping").subarray(14, 18),
    });
  for (const name of [
    "zero",
    "future",
    "packed",
    "withdrawn",
    "mixed",
    "unknown_type",
  ])
    assert.equal(
      readFleetIqPacket(vector(name, compatibility)).kind,
      "close_without_receipt",
      name,
    );
  for (const name of ["wrong_crc", "count_mismatch", "too_long"])
    assert.equal(
      readFleetIqPacket(vector(name)).kind,
      "close_without_receipt",
      name,
    );
  assert.equal(readFleetIqPacket(vector("truncated")).kind, "need_more");
});

test("reset declarations and exact replies keep the queue, reason, boot and status", () => {
  for (const [name, row] of Object.entries(reset)) {
    if (row.expected === "close_no_effect")
      assert.equal(
        readFleetIqPacket(vector(name, reset)).kind,
        "close_without_receipt",
        name,
      );
  }
  assert.deepEqual(packet(vector("event_reset", reset)), {
    type: "queue_reset",
    queue: 0,
    reason: 2,
    boot: 42,
    firstSequence: 0,
  });
  assert.deepEqual(packet(vector("first_ack", reset)), {
    type: "queue_reset_ack",
    queue: 1,
    reason: 1,
    boot: 10,
    firstSequence: 0,
    status: 0,
  });
  for (const name of ["old_ack", "changed_reason_ack"]) {
    const ack = packet(vector(name, reset));
    assert.equal(ack.type, "queue_reset_ack");
    assert.equal(ack.status, name === "old_ack" ? 1 : 2);
  }
});

test("reads only one prefix, owns every record, and preflights every identity", () => {
  const input = vector("coalesced");
  const first = readFleetIqPacket(input);
  assert.equal(first.kind, "packet");
  assert.equal(first.consumed, 99);
  const second = packet(input.subarray(first.consumed));
  assert.equal(first.packet.type, "telemetry");
  assert.equal(second.type, "telemetry");
  input.fill(0);
  assert.deepEqual(first.packet.records, [
    vector("two_buses").subarray(14, -5),
  ]);
  assert.deepEqual(second.records, [vector("full_fd").subarray(14, -5)]);
  for (const name of [
    "max_record",
    "max_packet",
    "repacked_retry",
    "position_io",
    "event",
  ]) {
    const original = vector(name);
    const data = packet(original);
    assert.ok(data.type === "telemetry" || data.type === "event");
    assert.deepEqual(
      encodeFleetIqPacket(original.readUInt8(10), data.records),
      original,
    );
  }
  for (const name of ["bad_boot", "duplicate_identity", "short_identity"])
    assert.equal(
      readFleetIqPacket(vector(name, delivery)).kind,
      "close_without_receipt",
      name,
    );
  const mixed = packet(vector("mixed_three", delivery));
  assert.equal(mixed.type, "telemetry");
  assert.equal(mixed.records.length, 3);
  const short = packet(vector("identity_only", delivery));
  assert.equal(short.type, "telemetry");
  assert.equal(short.records[0]?.length, 12);
});

test("reads exact, mixed and wrong-digest receipts without inferring a prefix", () => {
  const input = vector("two_receipts");
  const reply = packet(input);
  assert.equal(reply.type, "receipt");
  input.fill(0);
  assert.deepEqual(
    reply.entries.map((x) => x.sequence),
    [43, 42],
  );
  assert.deepEqual(reply.entries[1], {
    queue: 1,
    boot: 7,
    sequence: 42,
    outcome: 0,
    digest: Buffer.from("fac91ac575de74329b83be14b9a03105", "hex"),
  });
  const mixed = packet(vector("mixed_three", delivery));
  const outcomes = packet(vector("mixed_three", delivery, "receipt_hex"));
  assert.equal(mixed.type, "telemetry");
  assert.equal(outcomes.type, "receipt");
  assert.deepEqual(
    outcomes.entries.map((x) => x.outcome),
    [0, 1, 0],
  );
  for (const [index, entry] of outcomes.entries.entries()) {
    const item: Buffer | undefined = mixed.records[index];
    assert.ok(item);
    const digest: Buffer = createHash("sha256")
      .update(Buffer.from("f10210", "hex"))
      .update(item)
      .digest();
    assert.deepEqual(entry.digest, digest.subarray(0, 16));
  }
  const event = packet(vector("event_receipt"));
  assert.equal(event.type, "receipt");
  assert.deepEqual(
    event.entries[0]?.digest,
    createHash("sha256")
      .update(Buffer.from("f10211", "hex"))
      .update(vector("event").subarray(14, -5))
      .digest()
      .subarray(0, 16),
  );
  const bad = packet(vector("bad_digest"));
  assert.equal(bad.type, "receipt");
  assert.notDeepEqual(bad.entries[0]?.digest, reply.entries[1]?.digest);
  assert.equal(
    readFleetIqPacket(vector("outcome", compatibility)).kind,
    "close_without_receipt",
  );
});

test("reads CAN-only records within each item and preserves a zero-length FD sample", () => {
  assert.deepEqual(
    readCanRecord(vector("two_buses").subarray(14, -5)),
    twoBuses,
  );
  const full = vector("full_fd").subarray(14, -5);
  const record = readCanRecord(full);
  assert.ok(record);
  assert.deepEqual(
    record.groups[0]?.samples.map((s) => [
      s.id,
      s.offsetMs,
      s.observed,
      s.flags,
      s.data.length,
    ]),
    [
      [0x1fffffff, 0, 65535, 0x77, 64],
      [0x1fffffff, 70000, 1, 0x43, 0],
    ],
  );
  assert.deepEqual(encodeCanRecord(record), full);
  full.fill(0);
  assert.equal(record.groups[0]?.samples[0]?.data[63], 63);
  const data = packet(vector("mixed_three", delivery));
  assert.equal(data.type, "telemetry");
  assert.deepEqual(
    data.records.map((body) => Boolean(readCanRecord(body))),
    [true, false, true],
  );
  for (const bytes of [
    vector("fd_length_nine"),
    vector("unknown_required"),
    vector("can_flag", compatibility),
    vector("identity_only", delivery),
  ]) {
    const input = packet(bytes);
    assert.equal(input.type, "telemetry");
    for (const body of input.records)
      assert.equal(readCanRecord(body), undefined);
  }
});

test("keeps repeated IDs and times even at the unsigned uptime limit", () => {
  const sample = twoBuses.groups[0].samples[0];
  const record = {
    ...twoBuses,
    clock: 0,
    baseMs: (1n << 64n) - 1n,
    clockAgeSeconds: 0xffffffff,
    groups: [
      {
        bus: 1,
        slot: 255,
        samples: [
          sample,
          { ...sample, flags: 2, data: Buffer.alloc(8) },
          { ...sample, flags: 0x43, data: Buffer.alloc(8) },
        ],
      },
    ],
  } as const;
  assert.deepEqual(readCanRecord(encodeCanRecord(record)), record);
});

test("bounds CAN headers and payloads to their group within an identifiable record", () => {
  const body = vector("two_buses").subarray(14, -5);
  for (const [offset, value] of [
    [1, 3], // priority
    [2, 3], // clock
    [3, 1], // element count
    [26, 2], // truncated group header
    [26, 14], // truncated sample header
    [26, 22], // last payload byte falls outside the first group
    [27, 2], // reserved bus
    [28, 0], // reserved slot
    [29, 2], // missing sample
    [53, 0], // second group repeats CAN0
  ] as const) {
    const invalid = Buffer.from(body);
    invalid[offset] = value;
    const result = packet(fixtureFrame(0x10, [invalid]));
    assert.equal(result.type, "telemetry");
    assert.deepEqual(result.records, [invalid]);
    assert.equal(readCanRecord(invalid), undefined);
  }
  assert.equal(readCanRecord(body.subarray(0, -1)), undefined);
});

test("rejects malformed control items and duplicate receipts even with a valid CRC", () => {
  assert.equal(referenceCrc(Buffer.from("123456789")), 0xbb3d);
  for (const name of [
    "two_buses",
    "welcome",
    "two_receipts",
    "ping",
    "event",
    "max_packet",
  ]) {
    const bytes = vector(name);
    assert.equal(
      referenceCrc(bytes.subarray(8, -4)),
      bytes.readUInt32BE(bytes.length - 4),
    );
  }
  const entry = vector("two_buses_receipt").subarray(14, -5);
  const event = vector("event_receipt").subarray(14, -5);
  assert.equal(packet(fixtureFrame(0x20, [entry, event])).type, "receipt");
  const invalid: [number, Buffer[]][] = [
    [1, [Buffer.from("A1")]],
    [1, [Buffer.alloc(33, 65)]],
    [1, [Buffer.from([0xc1, 66, 67])]],
    [2, [Buffer.from([2])]],
    [2, [Buffer.alloc(2)]],
    [3, [Buffer.alloc(3)]],
    [4, [Buffer.alloc(5)]],
    [0x20, [entry, entry]],
    [0x20, [entry, entry.subarray(1)]],
    [0x20, [Buffer.alloc(26)]],
    [0x20, [Buffer.alloc(26, 2)]],
    [0x10, [vector("event").subarray(14, -5)]],
    [0x10, [Buffer.alloc(1025)]],
    [0x20, Array(17).fill(entry)],
    [0x20, [Buffer.alloc(0)]],
    [0xff, [Buffer.from([1])]],
  ];
  for (const [type, items] of invalid) {
    assert.equal(
      readFleetIqPacket(fixtureFrame(type, items)).kind,
      "close_without_receipt",
    );
    assert.throws(() => encodeFleetIqPacket(type, items), RangeError);
  }
  assert.throws(() => encodeFleetIqPacket(0x10, []), RangeError);
  assert.throws(
    () => encodeFleetIqPacket(0x10, [Buffer.alloc(1024), Buffer.alloc(1024)]),
    RangeError,
  );
  const sixteen = Array.from({ length: 16 }, (_, i) => {
    const copy = Buffer.from(entry);
    copy.writeUInt32BE(i, 5);
    return copy;
  });
  assert.deepEqual(
    encodeFleetIqPacket(0x20, sixteen),
    fixtureFrame(0x20, sixteen),
  );
});

test("closes on corrupted boundaries without searching for another preamble", () => {
  const valid = vector("hello");
  for (const [offset, value] of [
    [0, 1],
    [8, 0],
    [11, 0],
    [11, 17],
    [12, 1],
    [13, 9],
    [13, 0],
    [24, 2],
  ] as const) {
    const bad = Buffer.from(valid);
    bad[offset] = value;
    assert.equal(
      readFleetIqPacket(Buffer.concat([seal(bad), valid])).kind,
      "close_without_receipt",
    );
  }
  const extra = Buffer.from(valid);
  extra[11] = 2;
  extra[24] = 2;
  assert.equal(readFleetIqPacket(seal(extra)).kind, "close_without_receipt");
  const corrupt = Buffer.from(valid);
  corrupt[valid.length - 4] = 1;
  assert.equal(readFleetIqPacket(corrupt).kind, "close_without_receipt");
  assert.equal(
    readFleetIqPacket(Buffer.alloc(8)).kind,
    "close_without_receipt",
  );
});
