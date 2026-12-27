import {
  type BootOutcome,
  canRoverAck,
  canRoverPrefix,
} from "../wire/canrover.ts";
import {
  qualificationMetadata,
  qualificationStatus,
  qualificationWill,
} from "../wire/canrover-qualification.ts";
import { CanRoverQueues } from "./canrover-queues.ts";
import { type CheckpointStore, SpoolError } from "./spool.ts";

/** Each named timeline starts in a fresh private directory with a fixed seed. */
export type QualificationCase =
  | "live-first"
  | "history-first"
  | "offline-application"
  | "journal-replay";

/** A broker ACK advances the iterator only after any required application receipt. */
export type QualificationPublication = {
  topic: string;
  payload: Buffer;
  qos: number;
  retain: boolean;
  confirm?: (bytes: Buffer) => BootOutcome | undefined;
};

/** Transport drives one clean, granted connection in order. Never reuse an interrupted iterator. */
export type QualificationAttempt = {
  signal: AbortSignal;
  will: Buffer;
  frames: Generator<QualificationPublication>;
};

/** Schedule time is virtual. The adapter owns real deadlines and exact receipt topic and flag validation. */
type Options = {
  scenario: QualificationCase;
  store: CheckpointStore;
  sha256: (bytes: Buffer) => string;
  signal: AbortSignal;
  exchange: (attempt: QualificationAttempt) => Promise<boolean>;
};

const epochMs = 1798105668000;

/** Only state announcements are retained and they never need an application receipt. */
function retained(suffix: "meta" | "status", payload: Buffer) {
  return { topic: canRoverPrefix + suffix, payload, qos: 1, retain: true };
}

/**
 * Exercise the real queue and receipt window, holding only the live copy to
 * force the reversed delivery order. The clock anchor fixes UTC at 19,600 ms.
 */
export async function runQualification({
  scenario,
  store,
  sha256,
  signal,
  exchange,
}: Options) {
  let accepted = 0;
  let quarantined = false;
  const replay = scenario === "journal-replay";
  let complete = true;
  for (const b of replay ? [411, 412, 413] : [412]) {
    if (signal.aborted) break;
    const seed = {
      b,
      e: replay ? 1128 : 1129,
      t: replay ? 16950 : scenario === "offline-application" ? 17191 : 17101,
    };
    const sender = new CanRoverQueues({
      store,
      sha256,
      inflight: 1,
      qualification: true,
      ...(replay && b > 411
        ? {
            start: "reboot" as const,
            reset: b === 413 ? ("t" as const) : undefined,
          }
        : { start: seed }),
    });
    const attempt = bootAttempt(scenario, b, sender, signal, (outcome) => {
      if (outcome === "quarantined") quarantined = true;
      else accepted++;
    });
    if (!(await exchange(attempt)) || !attempt.finished() || quarantined) {
      complete = false;
      break;
    }
  }
  return {
    status: signal.aborted
      ? "cancelled"
      : quarantined
        ? "quarantined"
        : complete
          ? "complete"
          : "incomplete",
    accepted,
  };
}

/** Allocate one boot before opening TLS. Reboot reloads only the journaled cursors. */
function bootAttempt(
  scenario: QualificationCase,
  b: number,
  sender: CanRoverQueues,
  signal: AbortSignal,
  settle: (outcome: BootOutcome) => void,
) {
  const replay = scenario === "journal-replay";
  const offline = scenario === "offline-application";

  let elapsed = 0;
  const advance = (ms: number) => {
    elapsed = ms;
    sender.advanceTo(ms);
  };
  if (replay) {
    advance(b === 412 ? 850 : 18506);
    if (b !== 412) sender.capture(["tlm"]);
  } else if (!offline) {
    advance(18506);
    sender.capture(["tlm"]);
    advance(19600);
    sender.capture(["anchor"]);
    advance(742300);
  } else advance(1000);
  const handle = sender.connect();
  if (!handle) throw new SpoolError("spool-invalid");
  const connection = handle;
  const tp = () => (replay || elapsed < 19600 ? undefined : epochMs + elapsed);

  /** Freeze queue edges at capture, including the deliberately delayed snapshot. */
  const status = (
    ev: Parameters<typeof qualificationStatus>[0]["ev"],
    alarm = false,
  ) =>
    retained(
      "status",
      qualificationStatus({
        b,
        up: Math.floor(elapsed / 1000),
        ev,
        e: sender.position("e"),
        t: sender.position("t"),
        tp: tp(),
        alarm,
      }),
    );

  /** Serialize the single MQTT slot. A broker PUBACK can never confirm an original. */
  function* drain(eventsOnly = false): Generator<QualificationPublication> {
    while (!eventsOnly || sender.status("e").unsent.length) {
      const sent = sender.send(tp());
      if (!sent) break;
      let outcome: BootOutcome | undefined;
      yield {
        ...sent,
        confirm: (bytes) => {
          const [entry] = sender.receive(connection, {
            topic: canRoverAck,
            retain: false,
            qos: 1,
            bytes,
          });
          if (entry) {
            outcome = entry.outcome;
            settle(outcome);
          }
          return entry?.outcome;
        },
      };
      if (outcome !== "accepted") throw new SpoolError("spool-invalid");
      sender.puback(connection, sent.packetId);
    }
  }

  /** Advance the fixed capture schedule only after each preceding exchange settles. */
  function* schedule(): Generator<QualificationPublication> {
    if (replay) {
      yield* drain();
      if (b === 412) {
        sender.failWrite("t");
        advance(1000);
        yield status("change");
        yield* drain();
      }
      advance(b === 411 ? 59999 : 60000);
      return;
    }
    if (offline) {
      yield* drain();
      advance(18506);
      sender.capture(["tlm"]);
      yield* drain();
      advance(19900);
      sender.capture(["anchor"]);
      yield* drain();
      advance(762500);
      sender.capture(["alm"]);
      yield* drain();
      const delayed = status("change", true);
      advance(766700);
      sender.capture(["clear"]);
      yield* drain();
      yield status("change");
      yield delayed;
      advance(1632000);
      sender.capture(["diag"]);
      yield* drain();
      yield status("hb");
      advance(1680000);
      return;
    }
    yield* drain(true);
    const live = sender.capture(["battery"], tp());
    if (scenario === "live-first") yield* live;
    yield* drain();
    if (scenario === "history-first") yield* live;
    advance(752300);
    sender.capture(["change"]);
    yield* drain();
    advance(780000);
  }

  let done = false;

  /** The transport requests the first frame only after the exact fresh grant. */
  function* frames(): Generator<QualificationPublication> {
    sender.grant(connection, canRoverAck, 1);
    yield retained("meta", qualificationMetadata(b, tp()));
    yield status("birth");
    yield* schedule();
    yield status("shutdown");
    done = true;
  }

  return {
    will: qualificationWill(b),
    signal,
    frames: frames(),
    finished: () => done,
  };
}
