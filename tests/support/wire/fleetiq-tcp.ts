import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// fleetiq-platform@0f33a95833b4b3624069bdbc0e6978fa64d038b4, contracts/fleetiq-tcp/v2/vendor/FleetIQ-TCP-v2.0.0-rc.3.
function file(name: string) {
  return readFileSync(
    new URL(
      `../../../contracts/fleetiq-tcp/v2/${name}.fixture`,
      import.meta.url,
    ),
  );
}

const manifest = file("SHA256SUMS");
assert.equal(
  createHash("sha256").update(manifest).digest("hex"),
  "ba9852ad2c5635bc75555ac798a284919574c4ebf18bd884c6504a7f7146a6ad",
);

type Vector = { hex: string; receipt_hex?: string; expected?: string };

function suite(name: string) {
  const bytes = file(`${name}.json`);
  const hash = createHash("sha256").update(bytes).digest("hex");
  assert.ok(
    manifest.toString().split("\n").includes(`${hash}  vectors/${name}.json`),
  );
  return JSON.parse(bytes.toString());
}

const cases: (Vector & { name: string })[] = suite("base").cases;
export const base = Object.fromEntries(cases.map((row) => [row.name, row]));
export const delivery: Record<string, Vector> = suite("delivery").packets;
export const compatibility: Record<string, Vector> = suite("compatibility").new;
export const reset: Record<string, Vector> = suite("reset").packets;

export function vector(
  name: string,
  source: Record<string, Vector> = base,
  field: "hex" | "receipt_hex" = "hex",
) {
  const hex = source[name]?.[field];
  assert.ok(hex, name);
  return Buffer.from(hex.replaceAll(" ", ""), "hex");
}

// Independent §2.1 oracle. Divide MSB-first by 0x8005 after reflecting each byte.
function reflect(value: number, width: number) {
  let result = 0;
  for (let i = 0; i < width; i++) result = (result << 1) | ((value >>> i) & 1);
  return result;
}

export function referenceCrc(bytes: Buffer) {
  let remainder = 0;
  for (const byte of bytes) {
    remainder ^= reflect(byte, 8) << 8;
    for (let bit = 0; bit < 8; bit++) {
      remainder =
        ((remainder << 1) ^ (remainder & 0x8000 ? 0x8005 : 0)) & 0xffff;
    }
  }
  return reflect(remainder, 16);
}

// Build malformed packets without depending on the simulator encoder or CRC.
export function fixtureFrame(type: number, items: Buffer[]) {
  const length = items.reduce((size, b) => size + 2 + b.length, 5);
  const bytes = Buffer.alloc(length + 12);
  bytes.writeUInt32BE(length, 4);
  bytes.set([0xf1, 2, type, items.length], 8);
  let at = 12;
  for (const item of items) {
    bytes.writeUInt16BE(item.length, at);
    item.copy(bytes, at + 2);
    at += 2 + item.length;
  }
  bytes[at] = items.length;
  return seal(bytes);
}

export function seal(bytes: Buffer) {
  bytes.writeUInt32BE(referenceCrc(bytes.subarray(8, -4)), bytes.length - 4);
  return bytes;
}
