import {
  type CanRoverReceipt,
  canRoverAck,
  canRoverPrefix,
  canRoverReceipts,
} from "../wire/canrover.ts";
import {
  isQualificationKind,
  type QualificationKind,
} from "../wire/canrover-qualification.ts";
import {
  isStored,
  isTelemetry,
  type QueueKind,
  queueRecord,
  recoveryPayload,
} from "../wire/canrover-queue.ts";
import {
  appendGap,
  combine,
  firstRetainedSequence,
  mount,
  occupied,
  openRange,
  overwriteCount,
  type Ring,
  releaseReport,
  reservation,
  ringOf,
  type Start,
} from "./canrover-journal.ts";
import { Window } from "./canrover-window.ts";
import { type CheckpointStore, SpoolError } from "./spool.ts";

/** The caller supplies SHA-256 as lowercase hexadecimal for each stable record. */
type Options = {
  store: CheckpointStore;
  sha256: (bytes: Buffer) => string;
  inflight?: number;

  /** Inject a reproducible draw from -1 to 1. The default uses the midpoint. */
  jitter?: () => number;
} & Start;

const order = ["e", "t"] as const;

/** Build an owned publication for the synthetic device. Only queued sends get MQTT slots. */
function publication(
  kind: QueueKind,
  b: number,
  sq: number,
  history: boolean,
  tp?: number,
) {
  const suffix = isTelemetry(kind)
    ? history
      ? "tlm/hist"
      : "tlm/live"
    : kind === "clear"
      ? "alm"
      : kind === "diag" || kind === "alm"
        ? kind
        : "evt";
  return {
    ring: ringOf(kind),
    b,
    sq,
    topic: canRoverPrefix + suffix,
    retain: false,
    ...(history ? { h: true } : {}),
    payload: queueRecord(kind, b, sq, history, tp),
  };
}

/** Offline sender. One caller owns the locked store and drives all connection events serially. */
export class CanRoverQueues {
  readonly #jitter: () => number;
  readonly #limit: number;
  readonly #sha256: Options["sha256"];
  readonly #store: CheckpointStore;
  readonly #state: ReturnType<typeof mount>;
  readonly #bytes: Record<Ring, number>;
  readonly #windows: Record<Ring, Window>;
  #connection?: symbol;
  #nowMs = 0;
  #retryAtMs = 0;
  #backoffMs = 5000;
  #connectedAtMs = 0;
  #granted = false;
  readonly #flights = new Map<number, number>();
  #packetId = 1;

  // Send order disambiguates progress at identical virtual timestamps.
  #ordinal = 0;
  readonly #recoveries = new Map<string, number>();
  readonly #reportAfter = { t: 0, e: 0 };
  #failure?: "spool-io" | "invalid-jitter";

  /** Provision a synthetic sequence origin and persist the boot before connecting. */
  constructor(options: Options) {
    const { store, reset, sha256, inflight = 4, jitter = () => 0 } = options;
    if (!Number.isInteger(inflight) || inflight < 1 || inflight > 65535)
      throw new SpoolError("spool-invalid");
    this.#jitter = jitter;
    this.#limit = inflight;
    this.#store = store;
    this.#sha256 = sha256;
    this.#state = mount(store.read(), options);
    this.#bytes = { e: occupied(this.#state.e), t: occupied(this.#state.t) };
    this.#windows = {
      e: new Window(this.#state.e, inflight),
      t: new Window(this.#state.t, inflight),
    };
    this.#append(
      reset ? ["boot", reset === "t" ? "reset-t" : "reset-e"] : ["boot"],
    );
  }

  /** An interrupted replacement leaves the authoritative side unknown until reopen. */
  #commit() {
    this.#failure = "spool-io";
    this.#store.write(JSON.stringify(this.#state));
    this.#failure = undefined;
  }

  /** Stop after either an uncertain write or a failed backoff calculation. */
  #check() {
    if (this.#failure === "invalid-jitter")
      throw new RangeError("invalid-jitter");
    if (this.#failure) throw new SpoolError(this.#failure);
  }

  /** Commit the complete capture before any publication. */
  #append(kinds: readonly QueueKind[], tp?: number) {
    const planned = reservation(this.#state, this.#bytes, kinds);
    const live = [];
    for (const kind of kinds) {
      const ring = ringOf(kind);
      const log = this.#state[ring];
      log.rows.push([this.#state.b, kind]);
      log.next++;
      const window = this.#windows[ring];
      window.update(log.next, this.#limit);
      if (isTelemetry(kind) && this.#granted && window.backlog) {
        live.push({
          ...publication(kind, this.#state.b, log.next - 1, false, tp),
          qos: 0,
        });
      }
    }
    this.#commit();
    Object.assign(this.#bytes, planned);
    return live;
  }

  /** Only the qualification profile supplies UTC publication milliseconds, never persisted or hashed. */
  #checkClock(tp?: number) {
    if (
      tp !== undefined &&
      (this.#state.version !== "canrover-qualification-v1" ||
        !Number.isSafeInteger(tp) ||
        tp < 0)
    )
      throw new SpoolError("spool-invalid");
  }

  /** Queue in input order. Optional tp in UTC ms applies only to immediate qualification copies. */
  capture(
    kinds: readonly ("evt" | "alm" | "diag" | "tlm" | QualificationKind)[],
    tp?: number,
  ) {
    this.#check();
    this.#checkClock(tp);
    if (!Array.isArray(kinds) || kinds.length > 138000)
      throw new SpoolError("spool-invalid");
    const captured = [...kinds];
    const qualification = this.#state.version === "canrover-qualification-v1";
    if (
      captured.some(
        (kind) =>
          !["evt", "alm", "diag", "tlm"].includes(kind) &&
          !(qualification && isQualificationKind(kind)),
      )
    )
      throw new SpoolError("spool-invalid");
    return this.#append(captured, tp);
  }

  /** Capture the pinned invalid body under a header readable by this simulated device. */
  captureUnencodable(ring: Ring, version: 1 | 2 = 1) {
    this.#check();
    if ((ring !== "t" && ring !== "e") || (version !== 1 && version !== 2))
      throw new SpoolError("spool-invalid");
    this.#append([version === 1 ? `stored-${ring}` : `opaque-${ring}`]);
  }

  /** Quarantine may merge an outstanding snapshot with every newer loss into one u32. */
  #requireLossCapacity(ring: Ring) {
    if (openRange(this.#state[ring], this.#state.e)?.recs === 0xffffffff)
      throw new SpoolError("spool-capacity");
  }

  /** Model device flash loss independently of failures in the simulator's own store. */
  failWrite(ring: Ring) {
    this.#check();
    if (ring !== "t" && ring !== "e") throw new SpoolError("spool-invalid");
    this.#requireLossCapacity(ring);
    const sq = appendGap(this.#state, ring);
    const log = this.#state[ring];
    log.drop = combine(log.drop, { from: sq, to: sq, recs: 1, stuck: 0 });
    const window = this.#windows[ring];
    window.retire(sq);
    window.update(log.next, this.#limit);
    this.#commit();
    this.#queueReports();
  }

  /** Simulate a local USB action on one currently stuck sequence. Repeats are inert. */
  skipStuck(ring: Ring, sq: number) {
    this.#check();
    const window = this.#windows[ring];
    if (!window?.stuck.has(sq)) return false;
    this.#requireLossCapacity(ring);
    this.#overwrite(ring, sq);
    this.#commit();
    this.#queueReports();
    return true;
  }

  /** Release physical storage, counting only unconfirmed records as losses. */
  #overwrite(ring: Ring, sq: number) {
    const log = this.#state[ring];
    const window = this.#windows[ring];
    const row = log.rows[sq - firstRetainedSequence(log)];
    if (!row || row[1] === null) return;
    const [b, kind] = row;
    this.#bytes[ring] -= queueRecord(kind, b, sq).length;
    const outstanding = sq >= window.oldest && !window.confirmed.has(sq);
    if (outstanding && ring === "e") releaseReport(this.#state, sq, false);
    row[1] = null;
    if (!outstanding) return;
    log.drop = combine(log.drop, {
      from: sq,
      to: sq,
      recs: 1,
      stuck: Number(window.stuck.has(sq)),
    });
    window.retire(sq);
    window.update(log.next, this.#limit);
  }

  /** Only this explicit capture may overwrite the oldest rows of a full ring. */
  captureWithOverflow(kind: "evt" | "alm" | "diag" | "tlm") {
    this.#check();
    if (!["evt", "alm", "diag", "tlm"].includes(kind))
      throw new SpoolError("spool-invalid");
    const ring = ringOf(kind);
    const log = this.#state[ring];
    const count = overwriteCount(this.#state, this.#bytes[ring], kind);
    const first = firstRetainedSequence(log);
    for (let i = 0; i < count; i++) this.#overwrite(ring, first + i);
    log.rows.splice(0, count);
    const live = this.#append([kind]);
    this.#queueReports();
    return live;
  }

  /**
   * Freeze one range after initial drain or when a quarantined report is due
   * again. Keep the range open if E cannot yet fit the event.
   */
  #queueReports() {
    if (!this.#granted) return;
    for (const ring of order) {
      const log = this.#state[ring];
      if (
        !log.drop ||
        log.report !== undefined ||
        (this.#windows[ring].backlog && !log.reissue) ||
        this.#nowMs < this.#reportAfter[ring]
      )
        continue;
      const report = { ring, ...log.drop };
      try {
        reservation(this.#state, this.#bytes, [report]);
      } catch (error) {
        if (error instanceof SpoolError && error.category === "spool-capacity")
          continue;
        throw error;
      }
      log.report = this.#state.e.next;
      delete log.drop;
      delete log.reissue;
      this.#append([report]);
    }
  }

  /** A new clean connection owns the subscription and all following MQTT acknowledgements. */
  connect() {
    this.#check();
    if (this.#connection || this.#nowMs < this.#retryAtMs) return;
    this.#connectedAtMs = this.#nowMs;
    this.#connection = Symbol();
    return this.#connection;
  }

  /** Inject elapsed milliseconds since this boot. */
  advanceTo(ms: number) {
    this.#check();
    if (
      !Number.isSafeInteger(ms) ||
      ms < this.#nowMs ||
      ms > Number.MAX_SAFE_INTEGER - 86400000
    )
      throw new RangeError("invalid-time");
    for (const ring of order) {
      const interval = ring === "e" ? 5000 : 60000;
      if (Math.floor(ms / interval) === Math.floor(this.#nowMs / interval))
        continue;
      const log = this.#state[ring];
      const count = this.#windows[ring].oldest - firstRetainedSequence(log);
      if (count > 0) {
        log.rows.splice(0, count);
        this.#bytes[ring] = occupied(log);
        this.#commit();
      }
    }
    if (this.#connection) {
      let deadline = this.#granted ? Infinity : this.#connectedAtMs + 30000;
      for (const sentAtMs of this.#flights.values())
        deadline = Math.min(deadline, sentAtMs + 30000);
      for (const ring of order) {
        deadline = Math.min(deadline, this.#windows[ring].ordinaryDeadline());
      }

      // A late receipt can expose a send whose own timeout is already past.
      deadline = Math.max(deadline, this.#nowMs);
      for (const ring of order)
        this.#windows[ring].expireRecoveries(Math.min(ms, deadline));
      if (ms >= deadline) {
        for (const ring of order) this.#windows[ring].qualifyTimeout(deadline);
        this.#nowMs = deadline;
        this.disconnect(this.#connection);
      }
    }
    this.#nowMs = ms;
    this.#queueReports();
  }

  /** Rewind each sender independently, preserving out-of-order receipts until reboot. */
  disconnect(connection: symbol) {
    this.#check();
    if (!this.#connection || connection !== this.#connection) return;
    this.#connection = undefined;
    this.#granted = false;
    this.#flights.clear();
    this.#failure = "invalid-jitter";
    let jitter: number;
    try {
      jitter = this.#jitter();
    } catch {
      throw new RangeError("invalid-jitter");
    }
    if (!Number.isFinite(jitter) || Math.abs(jitter) > 1)
      throw new RangeError("invalid-jitter");
    this.#failure = undefined;
    if (this.#nowMs - this.#connectedAtMs >= 300000) this.#backoffMs = 5000;
    this.#retryAtMs =
      this.#nowMs + Math.round(this.#backoffMs * (1 + 0.2 * jitter));
    this.#backoffMs = Math.min(900000, this.#backoffMs * 2);
    for (const ring of order)
      this.#windows[ring].rewind(this.#state[ring].next, this.#limit);
  }

  /** Only the exact subscription at QoS 1 opens the sending gate. */
  grant(connection: symbol, topic: string, qos: number) {
    this.#check();
    if (!this.#connection || connection !== this.#connection || this.#granted)
      return;
    if (topic !== canRoverAck || qos !== 1) this.disconnect(connection);
    else {
      this.#granted = true;
      this.#reportAfter.e = this.#reportAfter.t = 0;
      this.#queueReports();
    }
  }

  /** FMS status includes both edges even while a loss is still open. */
  position(ring: Ring) {
    this.#check();
    const log = this.#state[ring];
    const range = openRange(log, this.#state.e);
    return [
      this.#windows[ring].oldest,
      log.next,
      ...(range ? [range.from, range.to] : []),
    ];
  }

  /** Snapshot sequence numbers within this epoch without exposing the retained buffers. */
  status(ring: Ring) {
    this.#check();
    const { pending, oldest, confirmed, nextSend, backlog, stuck } =
      this.#windows[ring];
    const queued = [...this.#windows[ring].held];
    for (let i = nextSend; i < this.#state[ring].next; i++)
      if (!confirmed.has(i)) queued.push(i);
    const drop = openRange(this.#state[ring], this.#state.e);
    return {
      ...(drop ? { drop } : {}),
      oldest,
      pending: [...pending.keys()],
      unsent: queued,
      backlog,
      ...(stuck.size
        ? { reason: "queue.stuck", stuck: [...stuck.keys()] }
        : {}),
    };
  }

  /** Positive and negative broker replies both settle only their own MQTT slot. */
  puback(connection: symbol, packetId: number) {
    this.#check();
    if (connection === this.#connection) this.#flights.delete(packetId);
  }

  /** Validate all entries before applying any. Return only newly transferred dispositions. */
  receive(
    connection: symbol,
    delivery: { topic: string; retain: boolean; qos: number; bytes: Buffer },
  ): CanRoverReceipt[] {
    this.#check();
    const { topic, retain, qos, bytes } = delivery;
    if (
      connection !== this.#connection ||
      !this.#granted ||
      retain !== false ||
      qos !== 1
    )
      return [];
    const entries = canRoverReceipts(topic, bytes);
    const transferred =
      entries?.filter((entry) => {
        const window = this.#windows[entry.ring];
        const sent = window.confirm(entry);
        if (!sent) return false;
        if (sent.sentAtMs !== undefined)
          for (const ring of order)
            this.#windows[ring].progress(sent.ordinal, this.#nowMs);
        if (entry.ring === "e") this.#settleReport(entry);
        window.update(this.#state[entry.ring].next, this.#limit);
        return true;
      }) ?? [];
    if (transferred.length) this.#queueReports();
    return transferred;
  }

  /** A replay can outlive its ownership of the range. Keep the recipe until E journals it. */
  #settleReport({ sq, outcome }: CanRoverReceipt) {
    const ring = releaseReport(this.#state, sq, outcome === "accepted");
    if (ring && outcome === "quarantined") {
      this.#state[ring].reissue = true;
      this.#reportAfter[ring] = this.#nowMs + 900000;
    }
  }

  /** Reserve or refresh one device-wide identity, returning the next eligible ms only if full. */
  #reserveRecovery(key: string) {
    for (const [id, expiry] of this.#recoveries)
      if (expiry <= this.#nowMs) this.#recoveries.delete(id);
    if (!this.#recoveries.has(key) && this.#recoveries.size >= 10)
      return Math.min(...this.#recoveries.values());
    this.#recoveries.set(key, this.#nowMs + 86400000);
  }

  /** Send in the shared window. Qualification tp is UTC ms for this ordinary publication only. */
  send(tp?: number) {
    this.#check();
    this.#checkClock(tp);
    if (!this.#granted) return;
    this.#queueReports();
    if (this.#flights.size >= this.#limit) return;
    for (const ring of order) {
      const window = this.#windows[ring];
      const log = this.#state[ring];
      for (;;) {
        const sq = window.candidate(this.#nowMs);
        if (sq - window.oldest >= 128) break;
        const row = log.rows[sq - firstRetainedSequence(log)];
        if (!row || row[1] === null) break;
        const [b, kind] = row;
        const raw = queueRecord(kind, b, sq);
        const digest = this.#sha256(raw).slice(0, 32);
        const timeouts = window.pending.get(sq)?.timeouts ?? 0;
        const stored = isStored(kind);
        const recovery = stored || timeouts >= 5;
        if (recovery) {
          const due = this.#reserveRecovery(`${ring}/${b}/${sq}`);
          if (due !== undefined) {
            window.advance(sq, log.next, this.#limit, due);
            this.#queueReports();
            continue;
          }
        }
        const frame = recovery
          ? {
              ring,
              b,
              sq,
              topic: `${canRoverPrefix}recover`,
              retain: false,
              h: undefined,
              payload: recoveryPayload(ring, b, sq, raw, digest, stored),
            }
          : publication(kind, b, sq, window.backlog, tp);
        window.pending.set(sq, {
          b,
          digest,
          sentAtMs: this.#nowMs,
          ordinal: ++this.#ordinal,
          progress: false,
          timeouts,
          stored,
        });
        while (this.#flights.has(this.#packetId))
          this.#packetId = (this.#packetId % 65535) + 1;
        const packetId = this.#packetId;
        this.#packetId = (packetId % 65535) + 1;
        this.#flights.set(packetId, this.#nowMs);
        const sent = {
          ...frame,
          qos: 1,
          packetId,
        };
        if (window.stuck.has(sq)) window.stuck.set(sq, this.#nowMs + 3600000);
        window.advance(sq, log.next, this.#limit);
        this.#queueReports();
        return sent;
      }
    }
  }
}
