import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  mqttClientId,
  mqttPayload,
  mqttReceipt,
  mqttUplink,
  receiptMatcher,
} from "../../src/wire/mqtt.ts";

// fleetiq-platform@63b85b51d94881951a81342fe08fc624e19c6890, contracts/mqtt/v1
const file = readFileSync(
  new URL("../../contracts/mqtt/v1/examples.json.fixture", import.meta.url),
);
const { binding, events, substitutions } = JSON.parse(file.toString());

test("gateway identity and signed frames match the pinned platform vectors", () => {
  assert.equal(
    createHash("sha256").update(file).digest("hex"),
    "547af6474d11003a0ebf73a1cf491cf7715a9b4b456d38f53a38576f37127fb4",
  );
  assert.equal(mqttClientId, binding.client_id);
  assert.equal(mqttUplink, binding.uplink);
  assert.equal(mqttReceipt, binding.receipt);
  for (const event of [events.A, events.B, events.C]) {
    assert.equal(
      mqttPayload(event.key, event.integer).toString("hex"),
      event.payload,
    );
  }
});

test("only the exact authorized receipt for the complete original bytes matches", () => {
  const match = receiptMatcher(Buffer.from(events.A.payload, "hex"), (frame) =>
    createHash("sha256").update(frame).digest(),
  );
  const accepted = Buffer.from(events.A.matching_receipt, "hex");
  assert.ok(match(binding.receipt, accepted));
  for (const { topic, payload } of Object.values(substitutions) as {
    topic: string;
    payload: string;
  }[]) {
    assert.equal(match(topic, Buffer.from(payload, "hex")), false);
  }
  for (const candidate of [
    accepted.subarray(1),
    Buffer.concat([accepted, Buffer.of(0)]),
    Buffer.from(events.B.matching_receipt, "hex"),
    Buffer.from(events.C.matching_receipt, "hex"),
  ]) {
    assert.equal(match(binding.receipt, candidate), false);
  }
  for (const offset of [0, 1, 17, 49]) {
    const malformed = Buffer.from(accepted);
    malformed[offset] = 0;
    assert.equal(match(binding.receipt, malformed), false);
  }
});

test("reject malformed keys and non-int32 readings before encoding", () => {
  for (const key of ["", `${events.A.key}00`, "x".repeat(32)])
    assert.throws(() => mqttPayload(key, 0), RangeError);
  for (const count of [1.1, -2147483649, 2147483648])
    assert.throws(() => mqttPayload(events.A.key, count), RangeError);
  for (const count of [-2147483648, 2147483647])
    assert.equal(mqttPayload(events.A.key, count).readInt32BE(22), count);
});
