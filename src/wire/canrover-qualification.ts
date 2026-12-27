import { canRoverClientId } from "./canrover.ts";

/** Closed fixture vocabulary. Buffers are binary CAN data, never encoded hex text. */
type Value =
  | string
  | number
  | boolean
  | Buffer
  | Value[]
  | { [key: string]: Value };

/** RFC 8949 preferred unsigned widths for the fixed fixture fields and lengths. */
function unsigned(value: number, major = 0) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError("invalid-field");
  if (value < 24) return Buffer.of(major | value);
  const bytes = Buffer.alloc(9);
  bytes.writeBigUInt64BE(BigInt(value), 1);
  const tag =
    value < 256 ? 24 : value < 65536 ? 25 : value <= 0xffffffff ? 26 : 27;
  const encoded = bytes.subarray(8 - (1 << (tag - 24)));
  encoded[0] = major | tag;
  return encoded;
}

/** Encode only the definite, integer-valued fixture subset in bytewise key order. */
function encode(value: Value): Buffer {
  if (typeof value === "number") return unsigned(value);
  if (typeof value === "boolean") return Buffer.of(value ? 0xf5 : 0xf4);
  if (typeof value === "string" || Buffer.isBuffer(value)) {
    const bytes = Buffer.from(value);
    return Buffer.concat([
      unsigned(bytes.length, typeof value === "string" ? 0x60 : 0x40),
      bytes,
    ]);
  }
  if (Array.isArray(value))
    return Buffer.concat([unsigned(value.length, 0x80), ...value.map(encode)]);
  const fields = Object.entries(value).map(([key, item]) =>
    Buffer.concat([encode(key), encode(item)]),
  );
  return Buffer.concat([
    unsigned(fields.length, 0xa0),
    ...fields.sort(Buffer.compare),
  ]);
}

/**
 * T6-position, fleetiq-platform@07acebad0a4275822950b55b9e480bf4732987f5.
 * Keep the typed position verbatim, including half-float zeros and altitude.
 * pos sorts after all two-byte keys. No JS number conversion may erase its types.
 */
function batteryRecord(header: Record<string, Value>) {
  const f: Value[] = [];
  for (const dt of [0, 5000]) {
    f.push(
      [
        769,
        dt,
        Buffer.from(dt ? "13f87fffa24300ff" : "13f8fe57a24300ff", "hex"),
        50,
      ],
      [770, dt + 2, Buffer.from("0258070840e20100", "hex"), 50],
      [771, dt + 4, Buffer.from("0c810c7544", "hex"), 50],
      [1028, dt + 6, Buffer.of(3), 5],
    );
  }
  const bytes = encode({
    ...header,
    mt: "tlm",
    t0: 1798106400000,
    p: [{ src: "a1", bus: 0, f }],
  });
  bytes[0] = bytes.readUInt8() + 1;
  return Buffer.concat([
    bytes,
    Buffer.from(
      "63706f73a961741b000001a2a77e682863616c74f9563063636f67f900006366697803636c6174fb40490fcd35a85879636c6f6efb402478183f91e647637361740e63737064f900006468646f70fb3feccccccccccccd",
      "hex",
    ),
  ]);
}

/** These additional immutable recipes belong only to the qualification journal. */
export const qualificationKinds = Object.freeze({
  e: Object.freeze(["anchor", "clear"] as const),
  t: Object.freeze(["battery", "change"] as const),
});

/** Only these additional captures may enter the qualification journal. */
export type QualificationKind = (typeof qualificationKinds)["e" | "t"][number];

const kinds = new Set<unknown>([
  ...qualificationKinds.e,
  ...qualificationKinds.t,
]);

/** Exclude internal recipes and unknown values at capture and dispatch. */
export function isQualificationKind(kind: unknown): kind is QualificationKind {
  return kinds.has(kind);
}

/** In queue templates the optional tp pair precedes tq and follows sq or st. */
export function publicationClock(tp: number) {
  return Buffer.concat([encode("tp"), unsigned(tp)]);
}

/**
 * CANRover@cd8a610 docs/protocol/examples/evt-clock-anchor.json and
 * alm-can-bus-off-cleared.json. The two irregular 0x404 changes use §4.3.3
 * flag bit 2. A raw device never publishes a decoded sparse part.
 */
export function qualificationRecord(
  kind: QualificationKind,
  b: number,
  sq: number,
  history: boolean,
  tp?: number,
) {
  const header = {
    pv: [1, 0],
    b,
    sq,
    ...(history ? { h: true } : {}),
    ...(tp === undefined ? {} : { tp }),
    tq: { src: "gnss", age: 1 },
  };
  switch (kind) {
    case "battery":
      return batteryRecord(header);
    case "anchor":
      return encode({
        ...header,
        mt: "evt",
        t: 1798105687600,
        k: "clock.anchor",
        sev: 0,
        src: "dev",
        d: { b, m: 19600, t: 1798105687600 },
      });
    case "clear":
      return encode({
        ...header,
        mt: "alm",
        t: 1798106434300,
        k: "can.bus_off",
        src: "dev",
        bus: 0,
        st: "cleared",
        sev: 3,
        aid: 1131,
        by: "device",
      });
    case "change":
      return encode({
        ...header,
        mt: "tlm",
        t0: 1798106411000,
        p: [
          {
            src: "a1",
            bus: 0,
            f: [
              [1028, 0, Buffer.of(2), 5, 4],
              [1028, 6250, Buffer.of(3), 6, 4],
            ],
          },
        ],
      });
  }
}

/** One clean connection per synthetic boot. The Will never carries queued state. */
export function qualificationWill(b: number) {
  return encode({
    pv: [1, 0],
    mt: "status",
    did: canRoverClientId,
    b,
    cn: 1,
    ev: "lwt",
    st: "offline",
  });
}

/** Synthetic subset of CANRover@cd8a610 docs/protocol/examples/meta.json, with no modem identifiers or command grant. */
export function qualificationMetadata(b: number, tp?: number) {
  return encode({
    pv: [1, 0],
    mt: "meta",
    did: canRoverClientId,
    b,
    ...(tp === undefined ? {} : { tp }),
    dev: {
      type: "canrover",
      prof: "battery",
      hw: { model: "CANRover-H5", rev: "proto1", hwid: "canrover-h5e5-proto1" },
      fw: "1.2.0+0",
      bl: "0.2.0",
    },
    src: [
      {
        slot: "a1",
        kind: "battery",
        bus: 0,
        tag: "BAT-0451",
        list: {
          name: "example-battery",
          ver: 1,
          hash: "46834516",
          origin: "template",
          crc: "46834516",
        },
      },
    ],
    caps: ["tlm", "raw", "hist", "pos", "evt", "alm", "diag"],
    lim: { maxp: 960, inflight: 1 },
    enc: "cbor",
    clk: "auto",
  });
}

/** FMS §4.3.2. These small schedules never fill one percent of T. */
export function qualificationStatus({
  b,
  up,
  ev,
  e,
  t,
  tp,
  alarm = false,
}: {
  b: number;
  up: number;
  ev: "birth" | "change" | "hb" | "shutdown";
  e: number[];
  t: number[];
  tp?: number;
  alarm?: boolean;
}) {
  return encode({
    pv: [1, 0],
    mt: "status",
    did: canRoverClientId,
    b,
    cn: 1,
    ev,
    up,
    hb: 900,
    ...(tp === undefined ? {} : { tp }),
    st: ev === "shutdown" ? "offline" : alarm ? "degraded" : "online",
    why: alarm ? ["can.bus_off"] : [],
    q: { pct: 0, e, t },
    alm: alarm ? [["can.bus_off", "dev", 1131, 0]] : [],
  });
}
