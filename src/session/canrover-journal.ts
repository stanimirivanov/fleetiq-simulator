import { Ajv2020 } from "ajv/dist/2020.js";
import type { CanRoverReceipt } from "../wire/canrover.ts";
import {
  type DropRange,
  type DropReport,
  type QueueKind,
  queueRecord,
} from "../wire/canrover-queue.ts";
import { SpoolError } from "./spool.ts";

/** Each sequence belongs to exactly one epoch in a mounted log. */
export type Ring = CanRoverReceipt["ring"];

/** Provision only an empty store. Explicit simulated loss is available only on reboot. */
export type Start =
  | { start: { b: number; t: number; e: number }; reset?: never }
  | { start: "reboot"; reset?: Ring };

/** The first retained sq is next minus the number of contiguous rows. */
export type Log = {
  next: number;
  rows: [b: number, kind: QueueKind | null][];
  drop?: DropRange;
  report?: number;
};

/** V2 adds loss ranges, gap markers and immutable report and stored recipes. */
type Checkpoint = {
  version: "canrover-queues-v1" | "canrover-queues-v2";
  b: number;
  e: Log;
  t: Log;
};

const rowLimit = { e: 13000, t: 125000 };
const capacity = { e: 1024 * 1024, t: 13 * 1024 * 1024 };
const u32 = { type: "integer", minimum: 0, maximum: 0xffffffff };

const counts = { from: u32, to: u32, recs: { ...u32, minimum: 1 }, stuck: u32 };
const range = {
  type: "object",
  properties: counts,
  required: Object.keys(counts),
  additionalProperties: false,
};
const report = {
  ...range,
  properties: { ...counts, ring: { enum: ["e", "t"] } },
  required: [...range.required, "ring"],
};

/** One past u32 is a closed sequence epoch. It cannot allocate another number. */
function schema(
  ring: Ring,
  kinds: string[],
  maxItems: number,
  legacy: boolean,
) {
  const recipe = legacy
    ? { enum: kinds }
    : {
        anyOf: [
          { enum: [...kinds, `stored-${ring}`, `opaque-${ring}`, null] },
          ...(ring === "e" ? [report] : []),
        ],
      };
  return {
    type: "object",
    required: ["next", "rows"],
    additionalProperties: false,
    properties: {
      ...(legacy ? {} : { drop: range, report: u32 }),
      next: { ...u32, maximum: 2 ** 32 },
      rows: {
        type: "array",
        maxItems,
        items: {
          type: "array",
          minItems: 2,
          maxItems: 2,
          prefixItems: [u32, recipe],
        },
      },
    },
  };
}

/** Keep the former closed schema for migration without admitting v2 data under v1. */
function validator(legacy: boolean) {
  return new Ajv2020({ ownProperties: true }).compile<Checkpoint>({
    type: "object",
    additionalProperties: false,
    required: ["version", "b", "e", "t"],
    properties: {
      version: { const: legacy ? "canrover-queues-v1" : "canrover-queues-v2" },
      b: u32,
      e: schema(
        "e",
        ["boot", "alm", "evt", "reset-e", "reset-t"],
        rowLimit.e,
        legacy,
      ),
      t: schema("t", ["diag", "tlm"], rowLimit.t, legacy),
    },
  });
}

const valid = validator(false);
const validLegacy = validator(true);

/** Each counted loss must correspond to an allocated position. */
function feasible(range: DropRange, next: number) {
  return (
    range.to < next &&
    (range.from === range.to || range.recs >= 2) &&
    range.recs <= range.to - range.from + 1 &&
    range.stuck <= range.recs
  );
}

/** Only missing positions can contribute to an open range, including its two endpoints. */
function checkLoss(log: Log, loss: DropRange) {
  if (!feasible(loss, log.next)) throw new SpoolError("spool-invalid");
  const first = firstRetainedSequence(log);
  let available = loss.to - loss.from + 1;
  for (let sq = Math.max(first, loss.from); sq <= loss.to; sq++) {
    if (log.rows[sq - first]?.[1] === null) continue;
    if (sq === loss.from || sq === loss.to)
      throw new SpoolError("spool-invalid");
    available--;
  }
  if (loss.recs > available) throw new SpoolError("spool-invalid");
}

/** Entries form a contiguous suffix. An empty log starts at the next allocation. */
export function firstRetainedSequence(log: Log) {
  return log.next - log.rows.length;
}

/** Charge stable record bytes, independent of JSON recipe size or connection history. */
export function occupied(log: Log) {
  const first = firstRetainedSequence(log);
  return log.rows.reduce(
    (total, [b, kind], i) =>
      total + (kind === null ? 0 : queueRecord(kind, b, first + i).length),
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
  if (
    (!valid(value) && !validLegacy(value)) ||
    JSON.stringify(value) !== body ||
    value.b === 0xffffffff
  )
    throw new SpoolError("spool-invalid");
  for (const ring of ["e", "t"] as const) {
    const log = value[ring];
    if (log.rows.length > log.next) throw new SpoolError("spool-invalid");
    if (log.drop) checkLoss(log, log.drop);
    if (log.report !== undefined) {
      const row =
        value.e.rows[log.report - firstRetainedSequence(value.e)]?.[1];
      if (!row || typeof row !== "object" || row.ring !== ring)
        throw new SpoolError("spool-invalid");
      checkLoss(log, row);
      if (log.drop) {
        const endpoints = [row.from, row.to];
        if (
          endpoints.includes(log.drop.from) ||
          endpoints.includes(log.drop.to)
        )
          throw new SpoolError("spool-invalid");
        checkLoss(log, combine(log.drop, row));
      }
    }
    let prior: number | undefined;
    for (const [b, kind] of log.rows) {
      if (b > value.b || (prior !== undefined && b < prior))
        throw new SpoolError("spool-invalid");

      // A replay can refer to an older T epoch. Validate the counts independently.
      if (kind && typeof kind === "object" && !feasible(kind, 2 ** 32))
        throw new SpoolError("spool-invalid");

      // Only a journaled prefix can leave E starting mid-boot.
      if (ring === "e" && prior !== undefined) {
        const newBoot = b > prior;
        if (kind !== null && newBoot !== (kind === "boot"))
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
    state.version = "canrover-queues-v2";

    // A report lives in E, even when it carries T's still-open loss range.
    if (reset === "e" && state.t.report !== undefined) {
      state.t.drop = openRange(state.t, state.e);
      delete state.t.report;
    }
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
    version: "canrover-queues-v2",
    b: start.b,
    e: { next: start.e, rows: [] },
    t: { next: start.t, rows: [] },
  };
}

/** Events and alarms share E. Telemetry and diagnostics share T. */
export function ringOf(kind: QueueKind): Ring {
  return kind === "diag" ||
    kind === "tlm" ||
    kind === "stored-t" ||
    kind === "opaque-t"
    ? "t"
    : "e";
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
    if (
      next[ring] - firstRetainedSequence(state[ring]) >= rowLimit[ring] ||
      next[ring] > 0xffffffff
    )
      throw new SpoolError("spool-capacity");
    planned[ring] += queueRecord(kind, state.b, next[ring]++).length;
    if (planned[ring] > capacity[ring]) throw new SpoolError("spool-capacity");
  }
  return planned;
}

/** A simulated failed NOR write spends a sequence, but has no bytes to replay. */
export function appendGap(state: Checkpoint, ring: Ring) {
  const log = state[ring];
  if (log.rows.length >= rowLimit[ring] || log.next > 0xffffffff)
    throw new SpoolError("spool-capacity");
  log.rows.push([state.b, null]);
  return log.next++;
}

/** Plan the smallest oldest-first overwrite for one explicit simulated flash capture. */
export function overwriteCount(
  state: Checkpoint,
  bytes: number,
  kind: QueueKind,
) {
  const ring = ringOf(kind);
  const log = state[ring];
  if (log.next > 0xffffffff) throw new SpoolError("spool-capacity");
  let excess =
    bytes + queueRecord(kind, state.b, log.next).length - capacity[ring];
  let count = 0;
  const first = firstRetainedSequence(log);
  while (excess > 0) {
    const row = log.rows[count];
    if (!row) throw new SpoolError("spool-capacity");
    if (row[1] !== null)
      excess -= queueRecord(row[1], row[0], first + count).length;
    count++;
  }
  return count;
}

/** Each report freezes only losses known at allocation. New losses wait separately. */
export function combine(
  left: DropRange | undefined,
  right: DropRange,
): DropRange {
  return {
    from: Math.min(left?.from ?? right.from, right.from),
    to: Math.max(left?.to ?? right.to, right.to),
    recs: (left?.recs ?? 0) + right.recs,
    stuck: (left?.stuck ?? 0) + right.stuck,
  };
}

/** Keep the frozen report visible until acceptance, even as the range grows. */
export function openRange(log: Log, events: Log) {
  const snapshot =
    log.report === undefined
      ? undefined
      : events.rows[log.report - firstRetainedSequence(events)]?.[1];
  if (snapshot && typeof snapshot === "object")
    return combine(log.drop, snapshot);
  return log.drop && { ...log.drop };
}

/** A quarantined report transfers only itself. Its losses still need a new sequence. */
export function releaseReport(
  state: Record<Ring, Log>,
  sq: number,
  report: DropReport,
  accepted: boolean,
) {
  const log = state[report.ring];
  if (log.report !== sq) return;
  if (!accepted) log.drop = combine(log.drop, report);
  delete log.report;
}
