import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { bootOutcome, canRoverBoot } from "../../src/wire/canrover.ts";
import {
  ackTopic,
  boot,
  firstEntry,
  mixed,
  otherEntry,
  quarantine,
  receipt,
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
