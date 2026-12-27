import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// fleetiq-platform@07acebad0a4275822950b55b9e480bf4732987f5, contracts/mqtt/canrover/v1/VERIFY.md.
function checked(name: string, hash: string) {
  const bytes = readFileSync(
    new URL(
      `../../../contracts/mqtt/canrover/v1/canrover-${name}.json.fixture`,
      import.meta.url,
    ),
  );
  assert.equal(createHash("sha256").update(bytes).digest("hex"), hash);
  return JSON.parse(bytes.toString());
}

const vectors = checked(
  "receipt-v1-vectors",
  "42e8eb66623b4d65c258371a09e95767adf875b35a938085dd14c299fa70bdcd",
);
export const stored = checked(
  "stored-recovery-v1-vector",
  "3d48bd351b078dc50728ce25bcd9a4ffa9cf65475d34301d36844a9e92d502a6",
);

export const boot = vectors.records.find(
  (row: { name: string }) => row.name === "E1-boot",
);
export const mixed = Buffer.from(vectors.receipts[1].receipt_cbor_hex, "hex");
export const ackTopic = `fms/v1/${vectors.org}/dev/${vectors.did}/ack`;

// Split the reviewed mixed vector at its definite list and entry boundaries.
export const firstEntry = mixed.subarray(20, 55);
export const otherEntry = mixed.subarray(55);
export const receipt = (...entries: Buffer[]) =>
  Buffer.concat([
    mixed.subarray(0, 19),
    Buffer.of(0x80 + entries.length),
    ...entries,
  ]);
export const quarantine = Buffer.concat([
  firstEntry.subarray(0, 9),
  otherEntry.subarray(9, 21),
  firstEntry.subarray(-17),
]);

export const diagnostics = vectors.records.find(
  (row: { name: string }) => row.name === "T5-diagnostics",
);

export const queueVectors = vectors.records.filter((row: { name: string }) =>
  ["E1-boot", "E2-alarm", "T3-no-clock", "T5-diagnostics"].includes(row.name),
);
