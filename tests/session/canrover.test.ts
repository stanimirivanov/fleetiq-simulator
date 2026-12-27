import assert from "node:assert/strict";
import { test } from "node:test";
import { runCanRover } from "../../src/session/canrover.ts";
import { ackTopic, boot, mixed } from "../support/wire/canrover.ts";

function fixture() {
  let body: string | undefined;
  return {
    store: {
      read: () => body,
      write: (value: string) => {
        body = value;
      },
    },
    signal: new AbortController().signal,
    binding: "a".repeat(64),
  };
}

test("reserve the original record before exchange and restore only the outstanding E1 after restart", async () => {
  const options = fixture();
  const frames: string[] = [];
  for (const puback of ["none", "rejected", "accepted", "unmatched"] as const) {
    const result = await runCanRover({
      ...options,
      action: frames.length ? "resume" : "publish",
      exchange: async ({ payload }) => {
        const { pending } = JSON.parse(options.store.read() ?? "");
        assert.deepEqual([pending.ring, pending.b, pending.sq], boot.identity);
        assert.equal(pending.record, boot.publish_cbor_hex);
        frames.push(payload.toString("hex"));
        payload.fill(0);
        return { puback, received: true };
      },
    });
    assert.deepEqual(result, { status: "pending", puback });
  }
  assert.deepEqual(frames, Array(4).fill(boot.publish_cbor_hex));
  await assert.rejects(
    runCanRover({
      ...options,
      action: "resume",
      exchange: async ({ matchesReceipt }) => {
        assert.equal(matchesReceipt(ackTopic, mixed), true);
        throw new Error("interrupted before PUBACK");
      },
    }),
    /interrupted before PUBACK/,
  );
  assert.deepEqual(
    await runCanRover({
      ...options,
      action: "resume",
      exchange: async () => assert.fail("republished after custody transfer"),
    }),
    { status: "accepted", puback: "none" },
  );
});

test("failed, conflicting and corrupt checkpoints cannot start another publication", async () => {
  const options = fixture();
  const exchange = async () => assert.fail("unexpected exchange");
  const resume = { ...options, action: "resume" as const, exchange };
  await assert.rejects(runCanRover(resume), /spool-invalid/);
  const publish = {
    ...options,
    action: "publish" as const,
    exchange,
    signal: AbortSignal.abort(),
  };
  assert.deepEqual(await runCanRover(publish), {
    status: "cancelled",
    puback: "none",
  });
  await assert.rejects(runCanRover(publish), /spool-exists/);
  await assert.rejects(
    runCanRover({ ...resume, binding: "b".repeat(64) }),
    /spool-mismatch/,
  );
  const body = options.store.read() ?? "";
  const state = JSON.parse(body);
  for (const bad of [
    "{",
    " ".repeat(1025),
    JSON.stringify({ ...state, pending: null }),
    JSON.stringify({ ...state, outcome: "accepted" }),
    JSON.stringify({ ...state, extra: true }),
    ...["b", "sq", "ring", "digest", "record"].map((key) =>
      JSON.stringify({ ...state, pending: { ...state.pending, [key]: 0 } }),
    ),
  ]) {
    options.store.write(bad);
    await assert.rejects(runCanRover(resume), /spool-invalid/);
  }
  options.store.write(body);
  await assert.rejects(
    runCanRover({
      ...resume,
      store: {
        read: options.store.read,
        write: () => {
          throw new Error("failed commit");
        },
      },
      exchange: async ({ matchesReceipt }) => {
        assert.throws(() => matchesReceipt(ackTopic, mixed), /failed commit/);
        assert.equal(matchesReceipt(ackTopic, mixed), false);
        return { puback: "accepted", received: false };
      },
    }),
    /spool-io/,
  );
  assert.equal(options.store.read(), body);
});

test("a retired exchange cannot release the next attempt's pending record", async () => {
  const options = fixture();
  let late: ((topic: string, bytes: Buffer) => boolean) | undefined;
  const result = await runCanRover({
    ...options,
    action: "publish",
    exchange: async ({ matchesReceipt }) => {
      late = matchesReceipt;
      assert.equal(matchesReceipt(ackTopic, Buffer.alloc(0)), false);
      return { puback: "accepted", received: false };
    },
  });
  assert.equal(result.status, "pending");
  assert.equal(late?.(ackTopic, mixed), false);
});
