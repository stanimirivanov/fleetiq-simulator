import assert from "node:assert/strict";
import { test } from "node:test";
import { exchangeCanRover } from "../../src/transport/mqtt.ts";
import {
  brokerAck,
  canRoverBroker,
  delivery,
  denial,
} from "../support/peers/canrover.ts";
import { ackTopic, boot, mixed } from "../support/wire/canrover.ts";

const attempt = {
  packetId: 2,
  payload: Buffer.from(boot.publish_cbor_hex, "hex"),
  timeoutMs: 2000,
  signal: new AbortController().signal,
  matchesReceipt: (topic: string, bytes: Buffer) =>
    topic === ackTopic && bytes.equals(mixed),
};

for (const version of ["3.1.1", "5.0"] as const) {
  test(`CANRover MQTT ${version} acknowledges an early receipt then waits for independent publisher PUBACK`, {
    timeout: 8000,
  }, async (t) => {
    const peer = await canRoverBroker(version, [
      {
        publish: (socket) => socket.write(delivery(version)),
        acknowledged: (socket) => socket.end(brokerAck),
      },
      {
        publish: (socket) =>
          socket.write(Buffer.concat([brokerAck, delivery(version)])),
      },
      { publish: (socket) => socket.end(brokerAck) },
      ...(version === "5.0"
        ? [
            {
              publish: (socket: import("node:tls").TLSSocket) =>
                socket.write(delivery(version)),
              acknowledged: (socket: import("node:tls").TLSSocket) =>
                socket.end(denial),
            },
          ]
        : []),
    ]);
    t.after(peer.close);
    const send = () => exchangeCanRover(peer.target, attempt);
    assert.deepEqual(await send(), { puback: "accepted", received: true });
    assert.deepEqual(await send(), { puback: "accepted", received: true });
    assert.deepEqual(await send(), { puback: "accepted", received: false });
    if (version === "5.0")
      assert.deepEqual(await send(), { puback: "rejected", received: true });
    assert.deepEqual(
      peer.acknowledgements,
      version === "5.0" ? [1, 1, 1] : [1, 1],
    );
  });
}

for (const version of ["3.1.1", "5.0"] as const) {
  test(`CANRover MQTT ${version} blocks publication without the exact fresh QoS 1 grant`, {
    timeout: 8000,
  }, async (t) => {
    const granted = version === "5.0" ? "900400010001" : "9003000101";
    const grants = [
      ...["00", "02", "80"].map((code) => granted.slice(0, -2) + code),
      granted.replace("0001", "0002"),
      `${granted}40020002`,
      version === "5.0" ? "90050001000101" : "900400010101",
    ];
    const peer = await canRoverBroker(
      version,
      grants.map((grant) => ({ grant: Buffer.from(grant, "hex") })),
    );
    t.after(peer.close);
    for (const grant of grants) {
      assert.deepEqual(
        await exchangeCanRover(peer.target, attempt),
        { puback: "none", received: false },
        grant,
      );
    }
    assert.equal(peer.publications.length, 0);
  });

  test(`CANRover MQTT ${version} requires live QoS 1 on the exact topic and valid packet framing`, {
    timeout: 8000,
  }, async (t) => {
    const peer = await canRoverBroker(version, [
      {
        publish: (socket) =>
          socket.write(
            Buffer.concat([
              delivery(version, mixed, 1, 0x33),
              delivery(version, mixed, 2, 0x30),
              delivery(version, mixed, 3, 0x32, `${ackTopic}/other`),
              brokerAck,
              delivery(version, mixed, 4, 0x3a),
            ]),
          ),
      },
      { publish: (socket) => socket.end(delivery(version, mixed, 0)) },
      { publish: (socket) => socket.end(Buffer.from("32ff07", "hex")) },
      { publish: (socket) => socket.end(Buffer.from("32810000", "hex")) },
      { publish: (socket) => socket.end(Buffer.from("3400", "hex")) },
      { publish: (socket) => socket.end(Buffer.from("40020003", "hex")) },
    ]);
    t.after(peer.close);
    const none = { puback: "none", received: false };
    for (const invalid of [
      { packetId: 3 },
      { payload: Buffer.alloc(115) },
      { signal: AbortSignal.abort() },
      { timeoutMs: 30001 },
    ])
      assert.deepEqual(
        await exchangeCanRover(peer.target, { ...attempt, ...invalid }),
        none,
      );
    let matches = 0;
    assert.deepEqual(
      await exchangeCanRover(peer.target, {
        ...attempt,
        matchesReceipt: (topic, bytes) => {
          matches++;
          return attempt.matchesReceipt(topic, bytes);
        },
      }),
      { puback: "accepted", received: true },
    );
    assert.equal(matches, 1);
    for (let i = 0; i < 5; i++)
      assert.deepEqual(await exchangeCanRover(peer.target, attempt), none);
    assert.deepEqual(peer.acknowledgements, [1, 3, 4]);
    assert.equal(peer.publications.length, 6);
  });
}
