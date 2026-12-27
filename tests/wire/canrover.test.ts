import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  bootOutcome,
  canRoverBoot,
  canRoverReceipts,
} from "../../src/wire/canrover.ts";
import { queueRecord, recoveryPayload } from "../../src/wire/canrover-queue.ts";
import {
  ackTopic,
  boot,
  diagnostics,
  firstEntry,
  mixed,
  otherEntry,
  quarantine,
  queueVectors,
  receipt,
  stored,
} from "../support/wire/canrover.ts";

test("CANRover E1-boot matches the pinned publication and stable digest in the mixed receipt", () => {
  const { ring, b, sq, record, digest } = canRoverBoot;
  assert.deepEqual([ring, b, sq], boot.identity);
  assert.equal(record, boot.publish_cbor_hex);
  assert.equal(
    digest,
    createHash("sha256")
      .update(Buffer.from(boot.digest_input_hex, "hex"))
      .digest("hex")
      .slice(0, 32),
  );
  assert.equal(bootOutcome(ackTopic, mixed), "accepted");
});

test("both terminal outcomes may follow unrelated records at every preferred counter width", () => {
  const unrelated = [
    "00",
    "17",
    "1818",
    "18ff",
    "190100",
    "1a00010000",
    "1affffffff",
  ].map((n) =>
    Buffer.concat([
      Buffer.from(`856174${n}${n}`, "hex"),
      otherEntry.subarray(9),
    ]),
  );
  assert.equal(
    bootOutcome(ackTopic, receipt(...unrelated, quarantine)),
    "quarantined",
  );
  assert.equal(bootOutcome(ackTopic, receipt(firstEntry)), "accepted");
  assert.equal(bootOutcome(ackTopic, receipt(otherEntry)), undefined);
  assert.equal(bootOutcome(`${ackTopic}/other`, mixed), undefined);
  for (const index of [2, 5, 8, 19, 34]) {
    const changed = Buffer.from(firstEntry);
    changed[index] = index === 2 ? 0x74 : changed.readUInt8(index) ^ 1;
    assert.equal(bootOutcome(ackTopic, receipt(changed)), undefined);
  }
});

test("a valid first entry cannot settle a partial, duplicate or non-deterministic receipt", () => {
  for (let end = 0; end < mixed.length; end++)
    assert.equal(bootOutcome(ackTopic, mixed.subarray(0, end)), undefined);
  for (const bad of [
    receipt(),
    receipt(firstEntry, quarantine),
    receipt(firstEntry, otherEntry, otherEntry),
    Buffer.concat([mixed, Buffer.of(0)]),
    Buffer.alloc(513),
    Buffer.concat([
      mixed.subarray(0, 19),
      Buffer.of(0x9f),
      mixed.subarray(20),
      Buffer.of(0xff),
    ]),
    receipt(
      firstEntry,
      ...Array.from({ length: 8 }, (_, n) =>
        Buffer.concat([
          Buffer.of(0x85, 0x61, 0x74, 0, n),
          otherEntry.subarray(9),
        ]),
      ),
    ),
  ])
    assert.equal(bootOutcome(ackTopic, bad), undefined);
  for (const index of [0, 4, 12, 13, 18, 19, 55, 56, 57, 58, 61, 64, 65, 76]) {
    const bad = Buffer.from(mixed);
    bad[index] = 0xff;
    assert.equal(bootOutcome(ackTopic, bad), undefined, String(index));
  }
  for (const n of [
    "1817",
    "1900ff",
    "1a0000ffff",
    "1b0000000100000000",
    "20",
    "f90000",
    "1a00",
  ]) {
    const malformed = Buffer.concat([
      Buffer.from(`856174${n}`, "hex"),
      otherEntry.subarray(6),
    ]);
    assert.equal(
      bootOutcome(ackTopic, receipt(firstEntry, malformed)),
      undefined,
    );
  }
});

test("the complete mixed list preserves both identities, outcomes and binary digests", () => {
  assert.deepEqual(canRoverReceipts(ackTopic, mixed), [
    {
      ring: "e",
      b: 412,
      sq: 1129,
      outcome: "accepted",
      digest: boot.receipt_digest_hex,
    },
    {
      ring: "t",
      b: 412,
      sq: 17192,
      outcome: "quarantined",
      digest: diagnostics.receipt_digest_hex,
    },
  ]);
  assert.equal(
    canRoverReceipts(ackTopic, receipt(firstEntry, otherEntry, firstEntry)),
    undefined,
  );
});

test("the queue's four synthetic profiles preserve the pinned stable CBOR and history insertion", () => {
  assert.equal(queueVectors.length, 4);
  for (const row of queueVectors) {
    const [, b, sq] = row.identity;
    const kind = row.record.k === "device.boot" ? "boot" : row.record.mt;
    assert.equal(
      queueRecord(kind, b, sq).toString("hex"),
      row.digest_input_hex,
    );
    if (kind === "tlm") {
      // T1-history without the publication clock, retaining its top-level history flag.
      assert.equal(
        queueRecord(kind, b, sq, true).toString("hex"),
        "a8616219019b6168f5617081a361668484190301004813e000789e4200ff1832841903020248025807083fe2010018328419030304450c760c6b4318328419040406410205636275730063737263626131626d30194844626d7463746c6d627076820100627371194236627471a163737263646e6f6e65",
      );
    }
  }
});

// FMS §4.3.5 at dannypm/CANRover@cd8a61068cdb5c573c13933947fbb4cfdf6633b9.
// Encoded independently with harness/mqtt/canrover.py:cbor at
// fleetiq-platform@07acebad0a4275822950b55b9e480bf4732987f5. E1 supplies
// m and tq. A +3000 ms NTP step and both format resets exercise new event keys.
test("synthetic event details and history flags survive preferred CBOR counter boundaries", () => {
  for (const [kind, b, sq, history, expected] of [
    [
      "evt",
      23,
      24,
      false,
      "aa6162176164a263636c6b636e747067737465705f6d73190bb8616b6a636c6f636b2e73746570616d190352626d74636576746270768201006273711818627471a163737263646e6f6e6563736576016373726363646576",
    ],
    [
      "reset-t",
      413,
      2,
      true,
      "ab616219019d6164a26377687966666f726d61746472696e6761746168f5616b6b71756575652e7265736574616d190352626d746365767462707682010062737102627471a163737263646e6f6e6563736576026373726363646576",
    ],
    [
      "reset-e",
      413,
      1,
      false,
      "aa616219019d6164a26377687966666f726d61746472696e676165616b6b71756575652e7265736574616d190352626d746365767462707682010062737101627471a163737263646e6f6e6563736576026373726363646576",
    ],
    [
      "boot",
      65535,
      65536,
      true,
      "ab616219ffff6164a362667767312e322e302b306372737468706f7765725f6f6e64736c6f74006168f5616b6b6465766963652e626f6f74616d190352626d74636576746270768201006273711a00010000627471a163737263646e6f6e6563736576006373726363646576",
    ],
    [
      "alm",
      256,
      255,
      true,
      "ae61621901006168f5616b6b63616e2e6275735f6f666661741b000001a2a77eba9462627966646576696365626d7463616c6d62707682010062737118ff62737466616374697665627471a263616765016373726364676e73736361696418ff636275730063736576036373726363646576",
    ],
    [
      "diag",
      4294967295,
      4294967295,
      true,
      "ae61621affffffff6168f56171a4636f6c640063706374006464726f700064726563730061741b000001a2a78c00a0626d7464646961676270768201006273711affffffff627471a263616765016373726364676e73736275701906606363616e82a762727819c288627374666163746976656362757300636572721164626f666601646b657074190514646c6f737400a762727800627374666e6f6c6973746362757301636572720064626f666600646b65707400646c6f73740063636c6ba364645f6d73190280676e74705f61676519032c68676e73735f61676501636d646da563726563006372656764686f6d6564636f6e6e036472737369383c6474656368634c54456372737468706f7765725f6f6e6474656d70181f",
    ],
  ] as const) {
    assert.equal(
      queueRecord(kind, b, sq, history).toString("hex"),
      expected,
      kind,
    );
  }
  for (const n of [-1, 0.5, 2 ** 32]) {
    assert.throws(() => queueRecord("tlm", n, 0), /invalid-counter/);
    assert.throws(() => queueRecord("alm", 0, n), /invalid-counter/);
  }
});

test("recovery envelopes preserve the exact stable or stored digest input and enforce both size limits", () => {
  const raw = queueRecord("stored-t", 411, 16952);
  assert.equal(raw.toString("hex"), stored.digest_input_hex);
  assert.equal(
    recoveryPayload(
      "t",
      411,
      16952,
      raw,
      stored.receipt_digest_hex,
      true,
    ).toString("hex"),
    stored.recovery.recovery_cbor_hex,
  );
  assert.equal(
    queueRecord("opaque-e", 411, 16952).subarray(0, 2).toString("hex"),
    "0201",
  );
  const t1 = queueVectors.find(
    (row: { name: string }) => row.name === "T3-no-clock",
  );
  const normal = recoveryPayload(
    "t",
    411,
    16950,
    Buffer.from(t1.digest_input_hex, "hex"),
    t1.receipt_digest_hex,
    false,
  );
  // Normal T1-T3 example, fleetiq-platform@07acebad contracts/mqtt/canrover/v1/VERIFY.md.
  assert.equal(
    createHash("sha256").update(normal).digest("hex"),
    "03788d4c1719f777011b3ce5ca961f591b82eb3a4aedf85421d5d685721ff122",
  );

  // Draft ADR-0024 gives 1062 and 1024 raw bytes with maximum-width identities.
  for (const [isStored, size, maximum] of [
    [false, 1062, 1133],
    [true, 1024, 1103],
  ] as const) {
    const wrap = (length: number) => {
      const bytes = Buffer.alloc(length);
      const digest = createHash("sha256")
        .update(bytes)
        .digest("hex")
        .slice(0, 32);
      return recoveryPayload(
        "t",
        0xffffffff,
        0xffffffff,
        bytes,
        digest,
        isStored,
      );
    };
    assert.equal(wrap(size).length, maximum);
    assert.throws(() => wrap(size + 1), /recovery-size/);
    assert.throws(
      () => recoveryPayload("t", 0, 0, raw, "ab", isStored),
      /invalid-digest/,
    );
  }
});

test("stored recovery headers reject non-u32 counters with the fixed wire category", () => {
  for (const n of [-1, 0.5, 2 ** 32, Number.NaN]) {
    assert.throws(
      () => queueRecord("stored-e", n, 0),
      /^RangeError: invalid-counter$/,
    );
    assert.throws(
      () => queueRecord("opaque-t", 0, n),
      /^RangeError: invalid-counter$/,
    );
  }
});
