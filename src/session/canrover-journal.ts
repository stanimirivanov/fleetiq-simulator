import { Ajv2020 } from "ajv/dist/2020.js";
import type { CanRoverReceipt } from "../wire/canrover.ts";
import { type QueueKind, queueRecord } from "../wire/canrover-queue.ts";
import { SpoolError } from "./spool.ts";

/** Each sequence belongs to exactly one epoch in a mounted log. */
export type Ring = CanRoverReceipt["ring"];

/** Provision only an empty store. Explicit simulated loss is available only on reboot. */
export type Start =
  | { start: { b: number; t: number; e: number }; reset?: never }
  | { start: "reboot"; reset?: Ring };

/** The first retained sq is next minus the number of contiguous rows. */
export type Log = { next: number; rows: [b: number, kind: QueueKind][] };

/** V1 freezes the synthetic fixture recipes and their counter substitution rules. */
type Checkpoint = { version: "canrover-queues-v1"; b: number; e: Log; t: Log };

const capacity = { e: 1024 * 1024, t: 13 * 1024 * 1024 };
const u32 = { type: "integer", minimum: 0, maximum: 0xffffffff };

/** One past u32 is a closed sequence epoch. It cannot allocate another number. */
function schema(kinds: string[], maxItems: number) {
  return {
    type: "object",
    required: ["next", "rows"],
    additionalProperties: false,
    properties: {
      next: { ...u32, maximum: 2 ** 32 },
      rows: {
        type: "array",
        maxItems,
        items: {
          type: "array",
          minItems: 2,
          maxItems: 2,
          prefixItems: [u32, { enum: kinds }],
        },
      },
    },
  };
}

const valid = new Ajv2020({ ownProperties: true }).compile<Checkpoint>({
  type: "object",
  additionalProperties: false,
  required: ["version", "b", "e", "t"],
  properties: {
    version: { const: "canrover-queues-v1" },
    b: u32,
    e: schema(["boot", "alm", "evt", "reset-e", "reset-t"], 13000),
    t: schema(["diag", "tlm"], 125000),
  },
});

/** Entries form a contiguous suffix. An empty log starts at the next allocation. */
export function firstRetainedSequence(log: Log) {
  return log.next - log.rows.length;
}

/** Charge stable record bytes, independent of JSON recipe size or connection history. */
export function occupied(log: Log) {
  const first = firstRetainedSequence(log);
  return log.rows.reduce(
    (total, [b, kind], i) => total + queueRecord(kind, b, first + i).length,
    0,
  );
}

/** Mount only canonical local checkpoints with ordered boots and a feasible cursor. */
function restore(body: string | undefined) {
  if (!body || body.length > 4000000) throw new SpoolError("spool-invalid");
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new SpoolError("spool-invalid");
  }
  if (!valid(value) || JSON.stringify(value) !== body || value.b === 0xffffffff)
    throw new SpoolError("spool-invalid");
  for (const ring of ["e", "t"] as const) {
    const log = value[ring];
    if (log.rows.length > log.next) throw new SpoolError("spool-invalid");
    let prior: number | undefined;
    for (const [b, kind] of log.rows) {
      if (b > value.b || (prior !== undefined && b < prior))
        throw new SpoolError("spool-invalid");

      // Only a journaled prefix can leave E starting mid-boot.
      if (ring === "e" && prior !== undefined) {
        const newBoot = b > prior;
        if (newBoot !== (kind === "boot"))
          throw new SpoolError("spool-invalid");
      }
      prior = b;
    }
    if (occupied(log) > capacity[ring]) throw new SpoolError("spool-invalid");
  }
  return value;
}

/** Never silently replace a lost checkpoint or reuse a boot after an explicit ring reset. */
export function mount(
  body: string | undefined,
  { start, reset }: Start,
): Checkpoint {
  if (
    reset !== undefined &&
    (start !== "reboot" || (reset !== "e" && reset !== "t"))
  )
    throw new SpoolError("spool-invalid");
  if (start === "reboot") {
    const state = restore(body);
    state.b++;
    if (reset) state[reset] = { next: 0, rows: [] };
    return state;
  }
  if (body !== undefined) throw new SpoolError("spool-exists");
  if (
    !start ||
    ![start.b, start.e, start.t].every(
      (n) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff,
    )
  )
    throw new SpoolError("spool-invalid");
  return {
    version: "canrover-queues-v1",
    b: start.b,
    e: { next: start.e, rows: [] },
    t: { next: start.t, rows: [] },
  };
}

/** Events and alarms share E. Telemetry and diagnostics share T. */
export function ringOf(kind: QueueKind): Ring {
  return kind === "diag" || kind === "tlm" ? "t" : "e";
}

/** Preflight both rings together so a rejected capture consumes no bytes or sequences. */
export function reservation(
  state: Checkpoint,
  bytes: Record<Ring, number>,
  kinds: readonly QueueKind[],
) {
  const planned = { ...bytes };
  const next = { e: state.e.next, t: state.t.next };
  for (const kind of kinds) {
    const ring = ringOf(kind);
    if (next[ring] > 0xffffffff) throw new SpoolError("spool-capacity");
    planned[ring] += queueRecord(kind, state.b, next[ring]++).length;
    if (planned[ring] > capacity[ring]) throw new SpoolError("spool-capacity");
  }
  return planned;
}
