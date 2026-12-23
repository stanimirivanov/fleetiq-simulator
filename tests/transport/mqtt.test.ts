import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { exchangeMqtt } from "../../src/transport/mqtt.ts";
import { mqttBroker } from "../support/peers/mqtt.ts";

// FleetIQ platform contracts/mqtt/v1/examples.json, event A.
const payload = Buffer.from(
  "01000102030405060708090a0b0c0d0e0f0467773031fffffff9",
  "hex",
);
const receipt = Buffer.from(
  "0101000102030405060708090a0b0c0d0e0f5e4f6a97dd4d879c8b2bfc8e9081e1d688bd176874607bb8f1213b74498d1a92",
  "hex",
);
const attempt = {
  packetId: 2,
  payload,
  signal: new AbortController().signal,
  timeoutMs: 2000,
  matchesReceipt: (topic: string, bytes: Buffer) =>
    topic === "fiq/v1/t/ta/c/ca/d/da/g/g1/receipt" && bytes.equals(receipt),
};
for (const version of ["3.1.1", "5.0"] as const) {
  test(`MQTT ${version} distinguishes broker-only ACK from a matching receipt`, async (t) => {
    const broker = await mqttBroker(version, ["puback", "receipt"]);
    t.after(broker.close);
    assert.deepEqual(await exchangeMqtt(broker.target, attempt), {
      puback: "accepted",
      received: false,
    });
    assert.deepEqual(await exchangeMqtt(broker.target, attempt), {
      puback: "accepted",
      received: true,
    });
    const timer = new AbortController();
    try {
      await Promise.race([
        broker.receiptAck,
        wait(1000, undefined, { signal: timer.signal }).then(() =>
          assert.fail("missing subscriber PUBACK"),
        ),
      ]);
    } finally {
      timer.abort();
    }
    assert.deepEqual(broker.publications, [payload, payload]);
  });
}

for (const version of ["3.1.1", "5.0"] as const) {
  test(`MQTT ${version} rejects invalid session and subscription before publish`, async (t) => {
    for (const reply of [
      "resumed",
      "qos0",
      "oversize",
      "unsolicited",
      "premature-ack",
      ...(version === "5.0"
        ? [
            "small",
            "bad-limit",
            "max-qos-zero",
            "duplicate-limit",
            "short-limit",
          ]
        : []),
    ]) {
      const broker = await mqttBroker(version, [reply]);
      t.after(broker.close);
      assert.deepEqual(
        await exchangeMqtt(broker.target, attempt),
        { puback: "none", received: false },
        reply,
      );
      assert.equal(broker.publications.length, 0);
    }
  });

  test(`MQTT ${version} accepts an early receipt and rejects corrupted or stale deliveries`, async (t) => {
    const invalid = [
      "wrong-topic",
      "wrong-key",
      "wrong-digest",
      "retained",
      "delivery-qos0",
      "zero-id",
      "short",
      "trailing",
      ...(version === "5.0" ? ["properties"] : []),
    ];
    const broker = await mqttBroker(version, [
      "early",
      ...invalid,
      "disconnect",
      "split",
    ]);
    t.after(broker.close);
    assert.deepEqual(await exchangeMqtt(broker.target, attempt), {
      puback: "none",
      received: true,
    });
    for (const reply of invalid)
      assert.deepEqual(
        await exchangeMqtt(broker.target, attempt),
        { puback: "accepted", received: false },
        reply,
      );
    assert.deepEqual(await exchangeMqtt(broker.target, attempt), {
      puback: "none",
      received: false,
    });
    assert.deepEqual(await exchangeMqtt(broker.target, attempt), {
      puback: "accepted",
      received: true,
    });
  });
}
test("MQTT 5.0 distinguishes successful, unmatched and negative PUBACKs", async (t) => {
  const broker = await mqttBroker("5.0", [
    "unmatched",
    "rejected",
    "bad-ack",
    "explicit",
    "long-reason",
    "reason",
    "user-property",
    "truncated-reason",
    "duplicate-reason",
    "invalid-utf8",
  ]);
  t.after(broker.close);
  for (const puback of [
    "unmatched",
    "rejected",
    "none",
    "accepted",
    "rejected",
    "rejected",
    "unmatched",
    "none",
    "none",
    "none",
  ])
    assert.deepEqual(await exchangeMqtt(broker.target, attempt), {
      puback,
      received: false,
    });
});

test("MQTT cancellation, receipt timeout and invalid trust retire the exchange", async (t) => {
  const abort = new AbortController();
  const broker = await mqttBroker("5.0", ["hold", "lost"], (reply) => {
    if (reply === "hold") abort.abort();
  });
  t.after(broker.close);
  const none = { puback: "none", received: false };
  for (let i = 0; i < 2; i++)
    assert.deepEqual(
      await exchangeMqtt(broker.target, { ...attempt, signal: abort.signal }),
      none,
    );
  assert.deepEqual(
    await exchangeMqtt(broker.target, { ...attempt, timeoutMs: 500 }),
    { puback: "accepted", received: false },
  );
  assert.deepEqual(
    await exchangeMqtt({ ...broker.target, ca: broker.target.cert }, attempt),
    none,
  );
  assert.deepEqual(
    await exchangeMqtt({ ...broker.target, key: "invalid" }, attempt),
    none,
  );
  assert.equal(broker.publications.length, 2);
});

for (const version of ["3.1.1", "5.0"] as const) {
  test(`MQTT ${version} responder remembers A across conflicting B and exact replay`, async (t) => {
    const broker = await mqttBroker(version, ["confirm", "confirm", "confirm"]);
    t.after(broker.close);
    // Platform examples B reuses A's key with a different reading.
    const conflict = Buffer.from(
      "01000102030405060708090a0b0c0d0e0f046777303100000008",
      "hex",
    );
    const delivered: Buffer[] = [];
    const send = (payload: Buffer) =>
      exchangeMqtt(broker.target, {
        ...attempt,
        packetId: broker.publications.length + 2,
        payload,
        matchesReceipt: (_, data) => {
          delivered.push(data);
          return true;
        },
      });
    assert.deepEqual(await send(payload), {
      puback: "accepted",
      received: true,
    });
    assert.deepEqual(await send(conflict), {
      puback: "accepted",
      received: false,
    });
    assert.deepEqual(await send(payload), {
      puback: "accepted",
      received: true,
    });
    assert.equal(new Set(broker.packetIds).size, 3);
    assert.deepEqual(delivered, [receipt, receipt]);
    assert.deepEqual(broker.publications, [payload, conflict, payload]);
  });
}

test("a failed or cancelled receipt check cannot complete the exchange", async (t) => {
  const broker = await mqttBroker("5.0", ["receipt", "receipt"]);
  t.after(broker.close);
  const controller = new AbortController();
  for (const matchesReceipt of [
    () => {
      controller.abort();
      return true;
    },
    () => {
      throw new Error("receipt check failed");
    },
  ]) {
    const signal = controller.signal.aborted
      ? attempt.signal
      : controller.signal;
    assert.deepEqual(
      await exchangeMqtt(broker.target, { ...attempt, signal, matchesReceipt }),
      { puback: "accepted", received: false },
    );
  }
});
