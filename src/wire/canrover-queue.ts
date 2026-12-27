/** Versioned fixture identifiers. Only the sender creates boot and reset events. */
export type QueueKind =
  | "tlm"
  | "diag"
  | "alm"
  | "evt"
  | "boot"
  | "reset-t"
  | "reset-e";

/** Encode only the preferred CBOR widths of the device counters. */
function counter(value: number) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff)
    throw new RangeError("invalid-counter");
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
    tail: "62737466616374697665627471a263616765016373726364676e737363616964",
  },
};

/**
 * FMS §4.3.5 at dannypm/CANRover@cd8a61068cdb5c573c13933947fbb4cfdf6633b9.
 * Use E1's timing for a synthetic +3000 ms NTP clock.step and queue.reset
 * after reformat. The d pair precedes h in deterministic key order.
 */
function event(kind: Exclude<QueueKind, "tlm" | "diag" | "alm">) {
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
 */
export function queueRecord(
  kind: QueueKind,
  b: number,
  sq: number,
  history = false,
): Buffer {
  const sequence = counter(sq);
  const header = (count: number) =>
    Buffer.concat([
      Buffer.of(0xa0 + count + Number(history), 0x61, 0x62),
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
    Buffer.from("627471a163737263646e6f6e6563736576", "hex"),
    Buffer.of(severity),
    Buffer.from("6373726363646576", "hex"),
  ]);
}
