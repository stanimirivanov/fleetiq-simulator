import { Ajv2020 } from "ajv/dist/2020.js";
import {
  type BootOutcome,
  bootOutcome,
  canRoverBoot,
} from "../wire/canrover.ts";
import type { MqttAttempt, MqttResult } from "./mqtt.ts";
import { type CheckpointStore, SpoolError } from "./spool.ts";

/** One invocation opens at most one clean connection under the private writer lock. */
type Options = {
  store: CheckpointStore;
  action: "publish" | "resume";
  binding: string;
  signal: AbortSignal;
  exchange: (attempt: MqttAttempt) => Promise<MqttResult>;
};

/** Preserve the terminal disposition across restart without recreating a pending boot. */
type State = { version: "canrover-boot-v1"; binding: string } & (
  | { pending: typeof canRoverBoot; outcome: null }
  | { pending: null; outcome: BootOutcome }
);

const valid = new Ajv2020({ ownProperties: true }).compile<State>({
  type: "object",
  additionalProperties: false,
  required: ["version", "binding", "pending", "outcome"],
  properties: {
    version: { const: "canrover-boot-v1" },
    binding: { type: "string", pattern: "^[a-f0-9]{64}$", maxLength: 64 },
    pending: { enum: [canRoverBoot, null] },
    outcome: { enum: [null, "accepted", "quarantined"] },
  },
});

/** Reject replacement, changed commissioning and any deviation from the pinned record. */
function open({ store, action, binding }: Options): State {
  const body = store.read();
  let state: unknown;
  if (action === "publish") {
    if (body !== undefined) throw new SpoolError("spool-exists");
    state = {
      version: "canrover-boot-v1",
      binding,
      pending: canRoverBoot,
      outcome: null,
    };
  } else {
    if (!body || body.length > 1024) throw new SpoolError("spool-invalid");
    try {
      state = JSON.parse(body);
    } catch {
      throw new SpoolError("spool-invalid");
    }
  }
  if (!valid(state) || (state.pending === null) === (state.outcome === null))
    throw new SpoolError("spool-invalid");
  if (state.binding !== binding) throw new SpoolError("spool-mismatch");
  if (action === "publish") store.write(JSON.stringify(state));
  return state;
}

/**
 * Reserve E1 before connecting. Commit custody synchronously on the matching
 * receipt, even if the publisher PUBACK is still outstanding or never arrives.
 */
export async function runCanRover(options: Options) {
  const { store, signal, exchange } = options;
  const state = open(options);
  if (!state.pending) return { status: state.outcome, puback: "none" } as const;
  if (signal.aborted) return { status: "cancelled", puback: "none" } as const;
  let outcome: BootOutcome | undefined;
  let writing = false;
  let active = true;
  let result: MqttResult;
  try {
    result = await exchange({
      packetId: 2,
      payload: Buffer.from(state.pending.record, "hex"),
      timeoutMs: 30000,
      signal,
      matchesReceipt: (topic, bytes) => {
        if (!active || outcome || signal.aborted || writing) return false;
        const match = bootOutcome(topic, bytes);
        if (!match) return false;
        writing = true;
        store.write(
          JSON.stringify({ ...state, pending: null, outcome: match }),
        );
        writing = false;
        outcome = match;
        return true;
      },
    });
  } finally {
    active = false;
  }

  // Transport contains callback exceptions while closing the socket.
  if (writing) throw new SpoolError("spool-io");
  return {
    status: outcome ?? (signal.aborted ? "cancelled" : "pending"),
    puback: result.puback,
  } as const;
}
