import {
  type CanRoverReceipt,
  canRoverAck,
  canRoverPrefix,
  canRoverReceipts,
} from "../wire/canrover.ts";
import { type QueueKind, queueRecord } from "../wire/canrover-queue.ts";
import {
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
  unsent: number;
  backlog = false;

  /** Once entered, history lasts through the last queued send on this connection. */
  update(next: number, limit: number) {
    this.unsent = Math.max(this.unsent, this.oldest);
    while (this.confirmed.has(this.unsent)) this.unsent++;
    let count = next - this.unsent;
    for (const sq of this.confirmed) if (sq >= this.unsent) count--;
    if (count > limit) this.backlog = true;
    if (count === 0) this.backlog = false;
  }

  readonly pending = new Map<
    number,
    { b: number; digest: string; sentAt?: number }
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
  constructor(log: Log) {
    this.oldest = log.next - log.rows.length;
    this.unsent = this.oldest;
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
  #now = 0;
  #retryAt = 0;
  #backoff = 5000;
  #connectedAt = 0;
  #granted = false;
  readonly #flights = new Map<number, number>();
  #packetId = 1;
  #failed = false;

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
      e: new Window(this.#state.e),
      t: new Window(this.#state.t),
    };
    this.#append(
      reset ? ["boot", reset === "t" ? "reset-t" : "reset-e"] : ["boot"],
    );
  }

  /** An interrupted replacement leaves the authoritative side unknown until reopen. */
  #commit() {
    this.#failed = true;
    this.#store.write(JSON.stringify(this.#state));
    this.#failed = false;
  }

  /** Refuse further activity on a poisoned checkpoint. */
  #check() {
    if (this.#failed) throw new SpoolError("spool-io");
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
    if (this.#connection || this.#now < this.#retryAt) return;
    this.#connectedAt = this.#now;
    this.#connection = Symbol();
    return this.#connection;
  }

  /** Inject elapsed milliseconds since this boot. */
  advanceTo(ms: number) {
    this.#check();
    if (
      !Number.isSafeInteger(ms) ||
      ms < this.#now ||
      ms > Number.MAX_SAFE_INTEGER - 1080000
    )
      throw new RangeError("invalid-time");
    for (const ring of order) {
      const interval = ring === "e" ? 5000 : 60000;
      if (Math.floor(ms / interval) === Math.floor(this.#now / interval))
        continue;
      const log = this.#state[ring];
      const count = this.#windows[ring].oldest - (log.next - log.rows.length);
      if (count > 0) {
        log.rows.splice(0, count);
        this.#bytes[ring] = occupied(log);
        this.#commit();
      }
    }
    if (this.#connection) {
      let deadline = this.#granted ? Infinity : this.#connectedAt + 30000;
      for (const sentAt of this.#flights.values())
        deadline = Math.min(deadline, sentAt + 30000);
      for (const ring of order) {
        const window = this.#windows[ring];
        const oldest = window.pending.get(window.oldest);
        if (oldest?.sentAt !== undefined)
          deadline = Math.min(deadline, oldest.sentAt + 120000);
      }
      if (ms >= deadline) {
        this.#now = deadline;
        this.disconnect(this.#connection);
      }
    }
    this.#now = ms;
  }

  /** Rewind each sender independently, preserving out-of-order receipts until reboot. */
  disconnect(connection: symbol) {
    this.#check();
    if (!this.#connection || connection !== this.#connection) return;
    const jitter = this.#jitter();
    if (!Number.isFinite(jitter) || Math.abs(jitter) > 1) {
      this.#failed = true;
      throw new RangeError("invalid-jitter");
    }
    this.#connection = undefined;
    this.#granted = false;
    this.#flights.clear();
    if (this.#now - this.#connectedAt >= 300000) this.#backoff = 5000;
    this.#retryAt = this.#now + Math.round(this.#backoff * (1 + 0.2 * jitter));
    this.#backoff = Math.min(900000, this.#backoff * 2);
    for (const ring of order) {
      const window = this.#windows[ring];
      for (const sent of window.pending.values()) delete sent.sentAt;
      window.unsent = window.oldest;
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
    const { pending, oldest, confirmed, unsent, backlog } = this.#windows[ring];
    const queued = [];
    for (let i = unsent; i < this.#state[ring].next; i++)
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
      if (window.unsent - window.oldest >= 128) continue;
      const sq = window.unsent;
      const row = log.rows[sq - (log.next - log.rows.length)];
      if (!row) continue;
      const [b, kind] = row;
      const digest = this.#sha256(queueRecord(kind, b, sq)).slice(0, 32);
      window.pending.set(sq, { b, digest, sentAt: this.#now });
      while (this.#flights.has(this.#packetId))
        this.#packetId = (this.#packetId % 65535) + 1;
      const packetId = this.#packetId;
      this.#packetId = (packetId % 65535) + 1;
      this.#flights.set(packetId, this.#now);
      const sent = {
        ...publication(kind, b, sq, window.backlog),
        qos: 1,
        packetId,
      };
      window.unsent++;
      window.update(log.next, this.#limit);
      return sent;
    }
  }
}
