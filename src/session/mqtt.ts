import { Ajv2020 } from "ajv/dist/2020.js";
import { mqttPayload, receiptMatcher } from "../wire/mqtt.ts";
import { type CheckpointStore, SpoolError } from "./spool.ts";

/** One clean connection, including subscription and response, has a single deadline. */
export type MqttAttempt = {
  payload: Buffer;
  signal: AbortSignal;
  timeoutMs: number;
  matchesReceipt: (topic: string, payload: Buffer) => boolean;
};

/** A hop acknowledgement never implies acceptance of the application record. */
export type MqttResult = {
  puback: "none" | "accepted" | "rejected" | "unmatched";
  received: boolean;
};

/** The CLI binds one commissioned epoch and private target to a locked checkpoint. */
type Options = {
  store: CheckpointStore;
  binding: string;
  epoch: string;
  action: "init" | "publish" | "resume";
  count?: number;
  signal: AbortSignal;
  digest: (payload: Buffer) => Buffer;
  wait: (ms: number, signal: AbortSignal) => Promise<void>;
  random: () => number;
  exchange: (attempt: MqttAttempt) => Promise<MqttResult>;
};

/** One epoch, its highest reservation, and at most one exact outstanding frame. */
type State = {
  version: "mqtt-v1";
  binding: string;
  epoch: string;
  counter: string;
  pending: string | null;
  attempts: number;
  puback: MqttResult["puback"];
};

const word = { type: "string", pattern: "^[a-f0-9]{16}$" };
const valid = new Ajv2020({ ownProperties: true }).compile<State>({
  type: "object",
  additionalProperties: false,
  required: [
    "version",
    "binding",
    "epoch",
    "counter",
    "pending",
    "attempts",
    "puback",
  ],
  properties: {
    version: { const: "mqtt-v1" },
    binding: { type: "string", pattern: "^[a-f0-9]{64}$" },
    epoch: word,
    counter: word,
    pending: { type: "string", nullable: true, pattern: "^[a-f0-9]{52}$" },
    attempts: { type: "integer", minimum: 0, maximum: 6 },
    puback: { enum: ["none", "accepted", "rejected", "unmatched"] },
  },
});

// Start at the reviewed example A so its epoch and reading reproduce that vector.
const first = 0x08090a0b0c0d0e0fn;

/** Admit only the current binding and canonical frame for the reserved counter. */
function open(options: Options): State {
  const { store, action, epoch, binding } = options;
  const body = store.read();
  let state: unknown;
  if (action === "init") {
    if (body !== undefined) throw new SpoolError("spool-exists");
    state = {
      version: "mqtt-v1",
      binding,
      epoch,
      counter: (first - 1n).toString(16).padStart(16, "0"),
      pending: null,
      attempts: 0,
      puback: "none",
    };
  } else {
    if (!body || body.length > 512) throw new SpoolError("spool-invalid");
    try {
      state = JSON.parse(body);
    } catch {
      throw new SpoolError("spool-invalid");
    }
  }
  if (!valid(state) || BigInt(`0x${state.counter}`) < first - 1n)
    throw new SpoolError("spool-invalid");
  if (state.epoch !== epoch || state.binding !== binding)
    throw new SpoolError("spool-mismatch");
  if (state.pending !== null) {
    const count = Buffer.from(state.pending, "hex").readInt32BE(22);
    if (
      BigInt(`0x${state.counter}`) < first ||
      mqttPayload(epoch + state.counter, count).toString("hex") !==
        state.pending
    )
      throw new SpoolError("spool-invalid");
  }
  return state;
}

/** Commit allocation and every attempt before exposure. Only a live match retires a head. */
export async function runMqtt(options: Options) {
  const { action, store, signal, exchange, wait, random, digest, count } =
    options;
  const state = open(options);
  const save = () => store.write(JSON.stringify(state));
  const result = (
    status: "initialized" | "cancelled" | "parked" | "complete",
  ) => ({ status, attempts: state.attempts, puback: state.puback });
  if (action === "init") {
    save();
    return result("initialized");
  }
  if (action === "publish") {
    if (state.pending !== null) throw new SpoolError("spool-exists");
    if (
      count === undefined ||
      !Number.isInteger(count) ||
      count < -2147483648 ||
      count > 2147483647
    )
      throw new SpoolError("spool-invalid");
    const next = BigInt(`0x${state.counter}`) + 1n;
    if (next > 0xffffffffffffffffn) throw new SpoolError("spool-capacity");
    state.counter = next.toString(16).padStart(16, "0");
    state.pending = mqttPayload(state.epoch + state.counter, count).toString(
      "hex",
    );
    state.attempts = 0;
    state.puback = "none";
    save();
  }
  if (state.pending === null) throw new SpoolError("spool-invalid");
  while (state.attempts < 6) {
    if (signal.aborted) return result("cancelled");

    // Reboot also pays the entire retry delay; fresh events are limited to ten per second.
    const ms =
      state.attempts === 0
        ? 100
        : Math.floor(500 * 2 ** (state.attempts - 1) * (1 + random()));
    await wait(ms, signal);
    if (signal.aborted) return result("cancelled");
    state.attempts++;
    state.puback = "none";
    save();
    const payload = Buffer.from(state.pending, "hex");
    const matches = receiptMatcher(payload, digest);
    let matched = false;
    const outcome = await exchange({
      payload,
      signal,
      timeoutMs: 10000,
      matchesReceipt: (topic, bytes) => {
        matched = matches(topic, bytes);
        return matched;
      },
    });
    state.puback = outcome.puback;
    if (!signal.aborted && outcome.received && matched) state.pending = null;
    save();
    if (state.pending === null) return result("complete");
  }
  return result("parked");
}
