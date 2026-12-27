import type { CanRoverReceipt } from "../wire/canrover.ts";
import { firstRetainedSequence, type Log } from "./canrover-journal.ts";

/** Read and send positions advance separately from the durable cursor. */
export class Window {
  oldest: number;
  nextSend: number;
  backlog = false;

  /** History lasts until all unsent work on this connection is sent or retired. */
  update(next: number, limit: number) {
    this.nextSend = Math.max(this.nextSend, this.oldest);
    while (this.confirmed.has(this.nextSend)) this.nextSend++;
    let count = next - this.nextSend + this.held.size;
    for (const sq of this.confirmed) if (sq >= this.nextSend) count--;
    if (count > limit) this.backlog = true;
    if (count === 0) this.backlog = false;
  }

  readonly pending = new Map<
    number,
    {
      b: number;
      digest: string;
      sentAtMs?: number;
      ordinal: number;
      progress: boolean;
      timeouts: number;
      stored: boolean;
    }
  >();
  readonly confirmed = new Set<number>();
  readonly stuck = new Map<number, number>();

  // Traversal can pass an unsent record while its first recovery awaits a slot.
  readonly held = new Set<number>();

  /** A terminal receipt qualifies only sends that were already waiting at transmission. */
  progress(ordinal: number, nowMs: number) {
    for (const waiting of this.pending.values()) {
      if (
        waiting.sentAtMs !== undefined &&
        waiting.ordinal < ordinal &&
        nowMs < waiting.sentAtMs + 120000
      )
        waiting.progress = true;
    }
  }

  /** A missed recovery never closes a connection, even if no other record progressed. */
  expireRecoveries(untilMs: number) {
    for (const [sq, sent] of this.pending) {
      if (
        (sent.stored || sent.timeouts >= 5) &&
        sent.sentAtMs !== undefined &&
        sent.sentAtMs + 120000 <= untilMs
      )
        this.stuck.set(sq, sent.sentAtMs + 3600000);
    }
  }

  /** The draft watches only oldest. A stuck hole anchors later sends without reconnects. */
  ordinaryDeadline() {
    const sent = this.pending.get(this.oldest);
    return sent?.sentAtMs !== undefined && !sent.stored && sent.timeouts < 5
      ? sent.sentAtMs + 120000
      : Infinity;
  }

  /** The disconnect at the first elapsed deadline counts at most once per oldest hole. */
  qualifyTimeout(deadlineMs: number) {
    const oldest = this.pending.get(this.oldest);
    if (oldest?.progress && this.ordinaryDeadline() <= deadlineMs)
      oldest.timeouts++;
  }

  /** New connections rewind the queued cursor. Hourly repeats reuse an earlier position. */
  candidate(nowMs: number) {
    for (const [sq, due] of this.stuck)
      if (sq < this.nextSend && due <= nowMs) return sq;
    return this.nextSend;
  }

  /** Rewind queued work and clear connection send times. Keep receipt eligibility and recovery state. */
  rewind(next: number, limit: number) {
    for (const sent of this.pending.values()) delete sent.sentAtMs;
    this.held.clear();
    this.nextSend = this.oldest;
    this.backlog = false;
    this.update(next, limit);
  }

  /** A budget hold remains unsent until transmission or retirement. */
  advance(sq: number, next: number, limit: number, deferredUntil?: number) {
    if (deferredUntil !== undefined) {
      this.stuck.set(sq, deferredUntil);
      if (sq === this.nextSend) this.held.add(sq);
    } else this.held.delete(sq);
    if (sq === this.nextSend) this.nextSend++;
    this.update(next, limit);
  }

  /** Out-of-order confirmations stay volatile until the oldest hole closes. */
  confirm({ b, sq, digest, outcome }: CanRoverReceipt) {
    const sent = this.pending.get(sq);
    if (
      sent?.b !== b ||
      sent.digest !== digest ||
      (sent.stored && outcome !== "quarantined")
    )
      return;
    this.retire(sq);
    return sent;
  }

  /** Only a receipt or a simulated physical loss can release a position. */
  retire(sq: number) {
    this.held.delete(sq);
    this.stuck.delete(sq);
    this.pending.delete(sq);
    this.confirmed.add(sq);
    while (this.confirmed.delete(this.oldest)) this.oldest++;
  }

  /** Replay every retained record, skipping permanent sequence gaps. */
  constructor(log: Log, limit: number) {
    this.oldest = firstRetainedSequence(log);
    this.nextSend = this.oldest;
    const first = this.oldest;
    for (const [i, row] of log.rows.entries())
      if (row[1] === null) this.retire(first + i);
    this.update(log.next, limit);
  }
}
