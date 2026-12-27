import {
  type CanRoverReceipt,
  canRoverAck,
  canRoverPrefix,
  canRoverReceipts,
} from "../wire/canrover.ts";
import { type QueueKind, queueRecord } from "../wire/canrover-queue.ts";
import {
  firstRetainedSequence,
  type Log,
  mount,
  occupied,
  type Ring,
  reservation,
  ringOf,
  type Start,
} from "./canrover-journal.ts";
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

/** Read and send positions advance separately from the durable cursor. */
class Window {
  oldest: number;
  nextSend: number;
  backlog = false;

  /** Once entered, history lasts through the last queued send on this connection. */
  update(next: number, limit: number) {
    this.nextSend = Math.max(this.nextSend, this.oldest);
    while (this.confirmed.has(this.nextSend)) this.nextSend++;
    let count = next - this.nextSend;
    for (const sq of this.confirmed) if (sq >= this.nextSend) count--;
    if (count > limit) this.backlog = true;
    if (count === 0) this.backlog = false;
  }

  readonly pending = new Map<
    number,
    { b: number; digest: string; sentAtMs?: number }
  >();
  readonly confirmed = new Set<number>();

  /** Out-of-order confirmations stay volatile until the oldest hole closes. */
  confirm({ b, sq, digest }: CanRoverReceipt) {
    const sent = this.pending.get(sq);
    if (sent?.b !== b || sent.digest !== digest) return false;
    this.pending.delete(sq);
    this.confirmed.add(sq);
    while (this.confirmed.delete(this.oldest)) this.oldest++;
    return true;
  }

  /** Initially every record retained by the journal needs a queued send. */
  constructor(log: Log, limit: number) {
    this.oldest = firstRetainedSequence(log);
    this.nextSend = this.oldest;
    this.update(log.next, limit);
  }
}

/** Build an owned publication for the synthetic device. Only queued sends get MQTT slots. */
function publication(kind: QueueKind, b: number, sq: number, history: boolean) {
  const suffix =
    kind === "tlm"
      ? history
        ? "tlm/hist"
        : "tlm/live"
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
    payload: queueRecord(kind, b, sq, history),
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
  #append(kinds: readonly QueueKind[]) {
    const planned = reservation(this.#state, this.#bytes, kinds);
    const live = [];
    for (const kind of kinds) {
      const ring = ringOf(kind);
      const log = this.#state[ring];
      log.rows.push([this.#state.b, kind]);
      log.next++;
      const window = this.#windows[ring];
      window.update(log.next, this.#limit);
      if (kind === "tlm" && this.#granted && window.backlog) {
        live.push({
          ...publication(kind, this.#state.b, log.next - 1, false),
          qos: 0,
        });
      }
    }
    this.#commit();
    Object.assign(this.#bytes, planned);
    return live;
  }

  /** Queue simultaneous captures in input order. Offline captures have no live copy. */
  capture(kinds: readonly ("evt" | "alm" | "diag" | "tlm")[]) {
    this.#check();
    if (!Array.isArray(kinds) || kinds.length > 138000)
      throw new SpoolError("spool-invalid");
    const captured = [...kinds];
    if (captured.some((kind) => !["evt", "alm", "diag", "tlm"].includes(kind)))
      throw new SpoolError("spool-invalid");
    return this.#append(captured);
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
      ms > Number.MAX_SAFE_INTEGER - 1080000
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
        const window = this.#windows[ring];
        const oldest = window.pending.get(window.oldest);
        if (oldest?.sentAtMs !== undefined)
          deadline = Math.min(deadline, oldest.sentAtMs + 120000);
      }
      if (ms >= deadline) {
        this.#nowMs = deadline;
        this.disconnect(this.#connection);
      }
    }
    this.#nowMs = ms;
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
    for (const ring of order) {
      const window = this.#windows[ring];
      for (const sent of window.pending.values()) delete sent.sentAtMs;
      window.nextSend = window.oldest;
      window.backlog = false;
      window.update(this.#state[ring].next, this.#limit);
    }
  }

  /** Only the exact subscription at QoS 1 opens the sending gate. */
  grant(connection: symbol, topic: string, qos: number) {
    this.#check();
    if (!this.#connection || connection !== this.#connection || this.#granted)
      return;
    if (topic !== canRoverAck || qos !== 1) this.disconnect(connection);
    else this.#granted = true;
  }

  /** Snapshot sequence numbers within this epoch without exposing the retained buffers. */
  status(ring: Ring) {
    this.#check();
    const { pending, oldest, confirmed, nextSend, backlog } =
      this.#windows[ring];
    const queued = [];
    for (let i = nextSend; i < this.#state[ring].next; i++)
      if (!confirmed.has(i)) queued.push(i);
    return { oldest, pending: [...pending.keys()], unsent: queued, backlog };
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
    return (
      entries?.filter((entry) => {
        const window = this.#windows[entry.ring];
        if (!window.confirm(entry)) return false;
        window.update(this.#state[entry.ring].next, this.#limit);
        return true;
      }) ?? []
    );
  }

  /** Transmit one queued record, subject to the shared broker window. */
  send() {
    this.#check();
    if (!this.#granted || this.#flights.size >= this.#limit) return;
    for (const ring of order) {
      const window = this.#windows[ring];
      const log = this.#state[ring];
      if (window.nextSend - window.oldest >= 128) continue;
      const sq = window.nextSend;
      const row = log.rows[sq - firstRetainedSequence(log)];
      if (!row) continue;
      const [b, kind] = row;
      const digest = this.#sha256(queueRecord(kind, b, sq)).slice(0, 32);
      window.pending.set(sq, { b, digest, sentAtMs: this.#nowMs });
      while (this.#flights.has(this.#packetId))
        this.#packetId = (this.#packetId % 65535) + 1;
      const packetId = this.#packetId;
      this.#packetId = (packetId % 65535) + 1;
      this.#flights.set(packetId, this.#nowMs);
      const sent = {
        ...publication(kind, b, sq, window.backlog),
        qos: 1,
        packetId,
      };
      window.nextSend++;
      window.update(log.next, this.#limit);
      return sent;
    }
  }
}
