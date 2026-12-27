import {
  isQualificationKind,
  publicationClock,
  type QualificationKind,
  qualificationRecord,
} from "./canrover-qualification.ts";

/** Version 2 uses the same device layout but is opaque to the pinned server. */
type StoredKind = "stored-t" | "stored-e" | "opaque-t" | "opaque-e";

/** A permanent local encoding failure has no ordinary publication. */
export function isStored(kind: QueueKind): kind is StoredKind {
  return (
    kind === "stored-t" ||
    kind === "stored-e" ||
    kind === "opaque-t" ||
    kind === "opaque-e"
  );
}

/** A ring's inclusive loss range counts actual losses, including a stuck subset. */
export type DropRange = {
  from: number;
  to: number;
  recs: number;
  stuck: number;
};

/** A frozen queue.dropped event always travels on E, whichever ring lost records. */
export type DropReport = DropRange & { ring: "e" | "t" };

/** Versioned fixture identifiers. Only the sender creates boot and reset events. */
export type QueueKind =
  | StoredKind
  | DropReport
  | QualificationKind
  | "tlm"
  | "diag"
  | "alm"
  | "evt"
  | "boot"
  | "reset-t"
  | "reset-e";

/** These recipes share a T sequence with diagnostics but can also produce a live copy. */
export function isTelemetry(kind: QueueKind) {
  return kind === "tlm" || kind === "battery" || kind === "change";
}

/** Reject non-integral and out-of-epoch values before any Buffer coercion. */
function checkCounter(value: number) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff)
    throw new RangeError("invalid-counter");
}

/** Encode only the preferred CBOR widths of the device counters. */
function counter(value: number) {
  checkCounter(value);
  if (value < 24) return Buffer.of(value);
  const width = value < 256 ? 1 : value < 65536 ? 2 : 4;
  const bytes = Buffer.alloc(1 + width);
  bytes[0] = width === 1 ? 24 : width === 2 ? 25 : 26;
  bytes.writeUIntBE(value, 1, width);
  return bytes;
}

/**
 * Fixed pairs from E1, E2, T3 and T5 at fleetiq-platform@07acebad0a4275822950b55b9e480bf4732987f5,
 * contracts/mqtt/canrover/v1/canrover-receipt-v1-vectors.json. Split at b, h and sq.
 * Keep the pinned acquisition times. This offline sender has no publication clock.
 */
const templates = {
  tlm: {
    count: 7,
    middle:
      "617081a361668484190301004813e000789e4200ff1832841903020248025807083fe2010018328419030304450c760c6b4318328419040406410205636275730063737263626131626d30194844626d7463746c6d",
    tail: "627471a163737263646e6f6e65",
  },
  diag: {
    count: 13,
    middle:
      "6171a4636f6c640063706374006464726f700064726563730061741b000001a2a78c00a0626d746464696167",
    tail: "627471a263616765016373726364676e73736275701906606363616e82a762727819c288627374666163746976656362757300636572721164626f666601646b657074190514646c6f737400a762727800627374666e6f6c6973746362757301636572720064626f666600646b65707400646c6f73740063636c6ba364645f6d73190280676e74705f61676519032c68676e73735f61676501636d646da563726563006372656764686f6d6564636f6e6e036472737369383c6474656368634c54456372737468706f7765725f6f6e6474656d70181f",
  },
  alm: {
    count: 13,
    middle:
      "616b6b63616e2e6275735f6f666661741b000001a2a77eba9462627966646576696365626d7463616c6d",
    tail: "627471a263616765016373726364676e737363616964",
  },
};

/**
 * FMS §4.3.5 at dannypm/CANRover@cd8a61068cdb5c573c13933947fbb4cfdf6633b9.
 * Use E1's timing for a synthetic +3000 ms NTP clock.step and queue.reset
 * after reformat. The d pair precedes h in deterministic key order.
 */
function event(
  kind: Exclude<
    QueueKind,
    StoredKind | QualificationKind | "tlm" | "diag" | "alm"
  >,
) {
  if (typeof kind === "object") {
    const { from, to, recs, stuck, ring } = kind;
    const detail = Buffer.concat([
      Buffer.of(0x61, 0x64, stuck ? 0xa5 : 0xa4),
      Buffer.from("\x62to"),
      counter(to),
      Buffer.from("\x64from"),
      counter(from),
      Buffer.from("\x64recs"),
      counter(recs),
      Buffer.from(`\x64ring\x61${ring}`),
      ...(stuck ? [Buffer.from("\x65stuck"), counter(stuck)] : []),
    ]);
    return {
      detail: detail.toString("hex"),
      key: "6d71756575652e64726f70706564",
      severity: 2,
    };
  }
  if (kind === "boot")
    return {
      detail:
        "6164a362667767312e322e302b306372737468706f7765725f6f6e64736c6f7400",
      key: "6b6465766963652e626f6f74",
      severity: 0,
    };
  if (kind === "evt")
    return {
      detail: "6164a263636c6b636e747067737465705f6d73190bb8",
      key: "6a636c6f636b2e73746570",
      severity: 1,
    };
  return {
    detail:
      "6164a26377687966666f726d61746472696e6761" +
      (kind === "reset-t" ? "74" : "65"),
    key: "6b71756575652e7265736574",
    severity: 2,
  };
}

/**
 * Reconstruct a fresh buffer from the immutable queue recipe. Omit history
 * for digest input and live copies. A device alarm uses its original sq as aid.
 * Stored recipes reproduce T-stored-unencodable at fleetiq-platform@07acebad
 * with the same empty array body and the selected header version and ring.
 */
export function queueRecord(
  kind: QueueKind,
  b: number,
  sq: number,
  history = false,
  tp?: number,
): Buffer {
  if (isQualificationKind(kind)) {
    checkCounter(b);
    checkCounter(sq);
    return qualificationRecord(kind, b, sq, history, tp);
  }
  if (isStored(kind)) {
    checkCounter(b);
    checkCounter(sq);
    const raw = Buffer.alloc(25);
    raw[0] = kind.startsWith("stored") ? 1 : 2;
    raw[1] = kind.endsWith("-t") ? 3 : 1;
    raw.writeUInt32LE(b, 4);
    raw.writeUInt32LE(sq, 8);
    raw.writeBigUInt64LE(18500n, 12);
    raw.writeUInt32LE(0xffffffff, 20);
    raw[24] = 0x80;
    return raw;
  }
  const sequence = counter(sq);
  const clock = tp === undefined ? Buffer.alloc(0) : publicationClock(tp);

  /** Count delivery-only pairs without changing the saved record. */
  const header = (count: number) =>
    Buffer.concat([
      Buffer.of(
        0xa0 + count + Number(history) + Number(tp !== undefined),
        0x61,
        0x62,
      ),
      counter(b),
    ]);
  const flag = history ? "6168f5" : "";
  const version = "627076820100627371";
  if (kind === "tlm" || kind === "diag" || kind === "alm") {
    const { count, middle, tail } = templates[kind];
    const parts = [
      header(count),
      Buffer.from(flag + middle + version, "hex"),
      sequence,
      ...(kind === "alm" ? [Buffer.from("62737466616374697665", "hex")] : []),
      clock,
      Buffer.from(tail, "hex"),
    ];
    if (kind === "alm")
      parts.push(
        sequence,
        Buffer.from("636275730063736576036373726363646576", "hex"),
      );
    return Buffer.concat(parts);
  }
  const { detail, key, severity } = event(kind);
  return Buffer.concat([
    header(10),
    Buffer.from(
      `${detail}${flag}616b${key}616d190352626d7463657674${version}`,
      "hex",
    ),
    sequence,
    clock,
    Buffer.from("627471a163737263646e6f6e6563736576", "hex"),
    Buffer.of(severity),
    Buffer.from("6373726363646576", "hex"),
  ]);
}

/**
 * FMS §4.3.10 at dannypm/CANRover@cd8a610. The byte string contains
 * the complete digest input. No outer history or publication clock.
 */
export function recoveryPayload(
  ring: "e" | "t",
  b: number,
  sq: number,
  raw: Buffer,
  digest: string,
  stored: boolean,
) {
  if (!/^[0-9a-f]{32}$/.test(digest)) throw new RangeError("invalid-digest");
  if (raw.length > (stored ? 1024 : 1062))
    throw new RangeError("recovery-size");
  const size = counter(raw.length);
  size[0] = size.readUInt8() | 0x40;
  const payload = Buffer.concat([
    Buffer.of(stored ? 0xa8 : 0xa7, 0x61, 0x62),
    counter(b),
    Buffer.from("626d74677265636f766572627076820100627371", "hex"),
    counter(sq),
    Buffer.from("\x63raw"),
    size,
    raw,
    Buffer.from(`\x64ring\x61${ring}\x66digest\x50`),
    Buffer.from(digest, "hex"),
    stored ? Buffer.from("6673746f726564f5", "hex") : Buffer.alloc(0),
  ]);
  if (payload.length > (stored ? 1103 : 1133))
    throw new RangeError("recovery-size");
  return payload;
}
