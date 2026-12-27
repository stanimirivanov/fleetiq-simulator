import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { queueRecord } from "../../src/wire/canrover-queue.ts";
import { inspectPublication } from "../support/wire/qualification.ts";

// fleetiq-platform@07acebad0a4275822950b55b9e480bf4732987f5, T6-position.
function reference(name: string) {
  const file = readFileSync(
    "contracts/mqtt/canrover/v1/canrover-receipt-v1-vectors.json.fixture",
  );
  assert.equal(
    hash("sha256", file),
    "42e8eb66623b4d65c258371a09e95767adf875b35a938085dd14c299fa70bdcd",
  );
  return JSON.parse(file.toString()).records.find(
    (r: { name: string }) => r.name === name,
  );
}

test("battery capture reproduces all eight frames, typed position and independent stable digest", () => {
  const position = reference("T6-position");
  const sent = queueRecord("battery", 412, 17102, false, 1798106410300);
  assert.ok(sent.equals(Buffer.from(position.publish_cbor_hex, "hex")));
  assert.equal(
    hash("sha256", queueRecord("battery", 412, 17102)),
    position.sha256,
  );
});

// CANRover@cd8a610 docs/protocol/examples/{evt-clock-anchor,alm-can-bus-off-cleared}.json
// and §4.3.3, bit 2 marks a change. The raw sample remains on the device topic.
test("anchor, same-aid clear and irregular on-change frames preserve acquisition evidence independently of publication", () => {
  const read = (kind: "anchor" | "clear" | "change", sq: number) =>
    inspectPublication(queueRecord(kind, 412, sq, true, 1798106440000)).fields;
  const anchor = read("anchor", 1130);
  assert.deepEqual(anchor.d, { b: 412, m: 19600, t: 1798105687600 });
  assert.equal(anchor.k, "clock.anchor");
  const clear = read("clear", 1132);
  assert.deepEqual(
    [clear.st, clear.aid, clear.t, clear.tp, clear.h],
    ["cleared", 1131, 1798106434300, 1798106440000, true],
  );
  const change = read("change", 17103);
  assert.deepEqual(change.p, [
    {
      src: "a1",
      bus: 0,
      f: [
        [1028, 0, "02", 5, 4],
        [1028, 6250, "03", 6, 4],
      ],
    },
  ]);
  assert.equal(change.t0, 1798106411000);
  for (const kind of ["anchor", "battery", "change", "clear"] as const) {
    const { digest } = inspectPublication(
      queueRecord(kind, 412, 1132, true, 1798106440000),
    );
    assert.ok(
      digest.equals(inspectPublication(queueRecord(kind, 412, 1132)).digest),
    );
  }
});

// Same pinned file. Publication times can change while the original stays fixed.
test("the published clock preserves each pinned E1, E2, T1, T2 and T5 publication byte", () => {
  for (const [name, kind] of [
    ["E1-boot", "boot"],
    ["E2-alarm", "alm"],
    ["T1-history", "tlm"],
    ["T2-live", "tlm"],
    ["T5-diagnostics", "diag"],
  ] as const) {
    const vector = reference(name);
    const { b, sq, h, tp } = vector.record;
    assert.ok(
      queueRecord(kind, b, sq, h, tp).equals(
        Buffer.from(vector.publish_cbor_hex, "hex"),
      ),
      name,
    );
  }
});
