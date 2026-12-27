import assert from "node:assert/strict";
import { hash } from "node:crypto";

// Independent RFC 8949 reader for the synthetic publications. Preserve the encoded
// pairs for receipt hashing, even when JS loses the wire distinction 0 vs 0.0.
export function inspectPublication(bytes: Buffer) {
  let offset = 0;
  const pairs: Buffer[] = [];
  function read(root = false): unknown {
    const tag = bytes.readUInt8(offset++);
    const major = tag >> 5;
    const info = tag & 31;
    if (tag === 0xf5) return true;
    if (tag === 0xf9 || tag === 0xfb) {
      const width = tag === 0xfb ? 8 : 2;
      const view = new DataView(bytes.buffer, bytes.byteOffset + offset, width);
      offset += width;
      return width === 8 ? view.getFloat64(0) : view.getFloat16(0);
    }
    assert.ok(info <= 27);
    const width = info < 24 ? 0 : 2 ** (info - 24);
    const n =
      width === 0
        ? info
        : width === 8
          ? Number(bytes.readBigUInt64BE(offset))
          : bytes.readUIntBE(offset, width);
    if (width)
      assert.ok(n >= ([24, 256, 65536, 4294967296][info - 24] ?? Infinity));
    offset += width;
    if (major === 0) return n;
    if (major === 1) return -n - 1;
    if (major === 2 || major === 3) {
      offset += n;
      return bytes.toString(major === 2 ? "hex" : "utf8", offset - n, offset);
    }
    if (major === 4) return Array.from({ length: n }, () => read());
    assert.equal(major, 5);
    const map: Record<string, unknown> = {};
    let previous = Buffer.alloc(0);
    for (let i = 0; i < n; i++) {
      const start = offset;
      const key = read();
      assert.ok(typeof key === "string");
      const encoded = bytes.subarray(start, offset);
      assert.ok(previous.compare(encoded) < 0);
      previous = Buffer.from(encoded);
      map[key] = read();
      if (root && key !== "h" && key !== "tp")
        pairs.push(bytes.subarray(start, offset));
    }
    return map;
  }
  const fields = read(true) as Record<string, unknown>;
  assert.equal(offset, bytes.length);
  const stable = Buffer.concat([Buffer.of(0xa0 + pairs.length), ...pairs]);
  return { fields, digest: hash("sha256", stable, "buffer").subarray(0, 16) };
}

// Construct replies from observed records only, without the device's encoder.
// These schedules use two-byte boots, two-byte sequences and T0 after reset.
export function replyTo(payload: Buffer, quarantine = false) {
  const { fields, digest } = inspectPublication(payload);
  const ring = fields.mt === "diag" || fields.mt === "tlm" ? "t" : "e";
  const counter = (value: unknown) => {
    assert.ok(
      typeof value === "number" &&
        (value === 0 || (value >= 256 && value <= 65535)),
    );
    return value ? Buffer.of(25, value >>> 8, value & 255) : Buffer.of(0);
  };
  return Buffer.concat([
    Buffer.from("a3626d746361636b6270768201006461636b73818561", "hex"),
    Buffer.from(ring),
    counter(fields.b),
    counter(fields.sq),
    Buffer.from(quarantine ? "\x6bquarantined\x50" : "\x68accepted\x50"),
    digest,
  ]);
}
