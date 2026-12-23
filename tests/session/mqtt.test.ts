import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  type MqttAttempt,
  type MqttResult,
  runMqtt,
} from "../../src/session/mqtt.ts";
import { mqttReceipt } from "../../src/wire/mqtt.ts";

function digest(frame: Buffer) {
  return createHash("sha256").update(frame).digest();
}

function fixture() {
  let body: string | undefined;
  const delays: number[] = [];
  const controls = new AbortController();
  const options = {
    store: {
      read: () => body,
      write: (value: string) => {
        body = value;
      },
    },
    binding: "a".repeat(64),
    epoch: "0001020304050607",
    signal: controls.signal,
    digest,
    wait: async (ms: number) => {
      delays.push(ms);
    },
    random: () => 0,
    exchange: async (_attempt: MqttAttempt): Promise<MqttResult> => {
      throw new Error("interrupted");
    },
  };
  return { options, delays, controls };
}

function accept({ payload, matchesReceipt }: MqttAttempt): MqttResult {
  const bytes = Buffer.concat([
    Buffer.of(1, 1),
    payload.subarray(1, 17),
    digest(payload),
  ]);
  return { puback: "none", received: matchesReceipt(mqttReceipt, bytes) };
}

test("reserve before send, recover exact bytes and never recycle a deleted key", async () => {
  const { options, delays } = fixture();
  assert.equal(
    (await runMqtt({ ...options, action: "init" })).status,
    "initialized",
  );
  const frames: string[] = [];
  await assert.rejects(
    runMqtt({
      ...options,
      action: "publish",
      count: -7,
      exchange: async ({ payload }) => {
        frames.push(payload.toString("hex"));
        payload.fill(0);
        throw new Error("interrupted");
      },
    }),
    /interrupted/,
  );
  const exchange = async (attempt: MqttAttempt) => {
    frames.push(attempt.payload.toString("hex"));
    return accept(attempt);
  };
  assert.deepEqual(await runMqtt({ ...options, action: "resume", exchange }), {
    status: "complete",
    attempts: 2,
    puback: "none",
  });
  assert.equal(
    (await runMqtt({ ...options, action: "publish", count: -7, exchange }))
      .attempts,
    1,
  );
  // A, A and C in the platform's contracts/mqtt/v1/examples.json.
  assert.deepEqual(frames, [
    "01000102030405060708090a0b0c0d0e0f0467773031fffffff9",
    "01000102030405060708090a0b0c0d0e0f0467773031fffffff9",
    "01000102030405060708090a0b0c0d0e100467773031fffffff9",
  ]);
  assert.deepEqual(delays, [100, 500, 100]);
});

test("PUBACK alone, an unverified success flag, and retries cannot unpark or overwrite the head", async () => {
  const { options, delays } = fixture();
  await runMqtt({ ...options, action: "init" });
  const result = await runMqtt({
    ...options,
    action: "publish",
    count: 8,
    random: () => 1,
    exchange: async ({ matchesReceipt }) => {
      assert.equal(matchesReceipt(mqttReceipt, Buffer.alloc(50)), false);
      return { puback: "accepted", received: true };
    },
  });
  assert.deepEqual(result, {
    status: "parked",
    attempts: 6,
    puback: "accepted",
  });
  assert.deepEqual(delays, [100, 1000, 2000, 4000, 8000, 16000]);
  assert.deepEqual(await runMqtt({ ...options, action: "resume" }), result);
  await assert.rejects(
    runMqtt({ ...options, action: "publish", count: 9 }),
    /spool-exists/,
  );
});

test("cancellation during the wait or after a matching reply preserves the head", async () => {
  const { options, controls } = fixture();
  await runMqtt({ ...options, action: "init" });
  const before = await runMqtt({
    ...options,
    action: "publish",
    count: 0,
    wait: async () => controls.abort(),
  });
  assert.deepEqual(before, {
    status: "cancelled",
    puback: "none",
    attempts: 0,
  });
  assert.deepEqual(await runMqtt({ ...options, action: "resume" }), before);
  const controller = new AbortController();
  const after = await runMqtt({
    ...options,
    action: "resume",
    signal: controller.signal,
    exchange: async (attempt) => {
      const result = accept(attempt);
      controller.abort();
      return { ...result, puback: "accepted" };
    },
  });
  assert.deepEqual(after, {
    status: "cancelled",
    puback: "accepted",
    attempts: 1,
  });
  assert.deepEqual(
    await runMqtt({
      ...options,
      action: "resume",
      signal: new AbortController().signal,
      exchange: async (attempt) => accept(attempt),
    }),
    { status: "complete", attempts: 2, puback: "none" },
  );
});

test("init, binding, epoch, frame and counter violations never replace history", async () => {
  const { options } = fixture();
  const resume = () => runMqtt({ ...options, action: "resume" });
  const init = () => runMqtt({ ...options, action: "init" });
  await assert.rejects(resume(), /spool-invalid/);
  await init();
  await assert.rejects(init(), /spool-exists/);
  await assert.rejects(resume(), /spool-invalid/);
  for (const override of [
    { binding: "b".repeat(64) },
    { epoch: "0".repeat(16) },
  ]) {
    await assert.rejects(
      runMqtt({ ...options, ...override, action: "publish", count: 0 }),
      /spool-mismatch/,
    );
  }
  for (const count of [undefined, 0.5, -2147483649, 2147483648])
    await assert.rejects(
      runMqtt({ ...options, action: "publish", count }),
      /spool-invalid/,
    );
  const original = JSON.parse(options.store.read() ?? "");
  for (const body of [
    "{",
    "x".repeat(513),
    ...[
      { extra: 1 },
      { version: "v2" },
      { counter: "0".repeat(16) },
      { attempts: 7 },
      { pending: "0".repeat(52) },
      { pending: "0".repeat(52), counter: "f".repeat(16) },
    ].map((patch) => JSON.stringify({ ...original, ...patch })),
  ]) {
    options.store.write(body);
    await assert.rejects(resume(), /spool-invalid/);
    assert.equal(options.store.read(), body);
  }
  options.store.write(JSON.stringify({ ...original, counter: "f".repeat(16) }));
  await assert.rejects(
    runMqtt({ ...options, action: "publish", count: 10 }),
    /spool-capacity/,
  );
});

test("an uncertain attempt write stops before the network is exposed", async () => {
  const { options } = fixture();
  await runMqtt({ ...options, action: "init" });
  const write = options.store.write;
  let writes = 0;
  options.store.write = (body: string) => {
    if (++writes === 2) throw new Error("storage failed");
    write(body);
  };
  await assert.rejects(
    runMqtt({ ...options, action: "publish", count: 1 }),
    /storage failed/,
  );
  const result = await runMqtt({
    ...options,
    action: "resume",
    exchange: async (attempt) => accept(attempt),
  });
  assert.equal(result.attempts, 1);
});
