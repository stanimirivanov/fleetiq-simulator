import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { once } from "node:events";
import { createServer, type TLSSocket } from "node:tls";
import { inspectPublication, replyTo } from "../wire/qualification.ts";
import { delivery } from "./canrover.ts";
import { credentials } from "./mqtt-tls.ts";

const { server, client } = credentials("qualification-publisher");
const prefix = "fms/v1/demo/dev/CR1-000017/";
type Fault =
  | "downgrade"
  | "withhold"
  | "retained"
  | "wrong-digest"
  | "trailing"
  | "quarantine"
  | "held-puback"
  | "silent"
  | "reject"
  | "no-retain";

// An independent OASIS MQTT §3 peer. Keep only hashes, packet counts and
// synthetic event summaries in test evidence. Never persist a TLS transcript.
export async function qualificationBroker(
  version: "3.1.1" | "5.0",
  fault?: Fault,
) {
  const v5 = version === "5.0";
  const sockets = new Set<TLSSocket>();
  const packets: string[] = [];
  const timeline: string[] = [];
  let closed = 0;
  let disconnects = 0;
  let receiptAcks = 0;
  const broker = createServer(
    { ...server, ca: client.cert, requestCert: true, rejectUnauthorized: true },
    (socket) => {
      sockets.add(socket);
      socket.setNoDelay(true);
      socket.on("close", () => {
        sockets.delete(socket);
        closed++;
      });
      socket.on("error", () => socket.destroy());
      let pending = Buffer.alloc(0);
      let step = 0;
      let packetId = 1;
      let receipts = 0;
      let boot = 0;
      function consume(header: number, body: Buffer) {
        if (step === 0) {
          assert.equal(header, 0x10);
          const preamble = Buffer.from(
            v5
              ? "00044d515454052e00b4082100012700000400000a"
              : "00044d515454042e00b4000a",
            "hex",
          );
          assert.ok(body.subarray(0, preamble.length).equals(preamble));
          const start = preamble.length;
          assert.equal(body.toString("utf8", start, start + 10), "CR1-000017");
          if (v5) assert.equal(body[start + 10], 0);
          const at = start + (v5 ? 11 : 10);
          const length = body.readUInt16BE(at);
          assert.equal(
            body.toString("utf8", at + 2, at + 2 + length),
            `${prefix}status`,
          );
          const will = body.subarray(at + 4 + length);
          assert.equal(body.readUInt16BE(at + 2 + length), will.length);
          const { fields } = inspectPublication(will);
          boot = Number(fields.b);
          assert.deepEqual(fields, {
            b: boot,
            cn: 1,
            did: "CR1-000017",
            ev: "lwt",
            mt: "status",
            st: "offline",
            pv: [1, 0],
          });
          timeline.push(`will/${boot}`);
          step++;
          if (fault !== "silent")
            socket.write(
              Buffer.from(
                v5
                  ? fault === "no-retain"
                    ? "20050000022500"
                    : "2003000000"
                  : "20020000",
                "hex",
              ),
            );
          return;
        }
        if (step === 1) {
          assert.equal(header, 0x82);
          assert.ok(
            body.equals(
              Buffer.concat([
                Buffer.from(v5 ? "000100001e" : "0001001e", "hex"),
                Buffer.from(`${prefix}ack`),
                Buffer.of(v5 ? 9 : 1),
              ]),
            ),
          );
          step++;
          socket.write(
            Buffer.from([
              0x90,
              v5 ? 4 : 3,
              0,
              1,
              ...(v5 ? [0] : []),
              fault === "downgrade" ? 0 : 1,
            ]),
          );
          return;
        }
        if (header === 0xe0) {
          assert.equal(body.length, 0);
          assert.equal(receipts, receiptAcksForConnection);
          disconnects++;
          socket.end();
          return;
        }
        if (header === 0x40) {
          assert.equal(body.length, 2);
          assert.equal(body.readUInt16BE(0), ++receiptAcksForConnection);
          receiptAcks++;
          return;
        }
        const topicLength = body.readUInt16BE(0);
        const topic = body.toString("utf8", 2, 2 + topicLength);
        const qos = header === 0x30 ? 0 : 1;
        let offset = 2 + topicLength;
        if (qos) {
          assert.equal(body.readUInt16BE(offset), ++packetId);
          offset += 2;
        }
        if (v5) assert.equal(body[offset++], 0);
        const payload = body.subarray(offset);
        const { fields, digest } = inspectPublication(payload);

        // Independent stable hashes from the pinned T6, T5, E2 and T3 examples.
        if (fields.sq === 17102)
          assert.equal(
            digest.toString("hex"),
            "881ac5adda815509858d024b29752847",
          );
        if (fields.sq === 17192)
          assert.equal(
            digest.toString("hex"),
            "3b61eae7af066efa9a12ecc51be34c43",
          );
        if (fields.sq === 1131 && fields.mt === "alm")
          assert.equal(
            digest.toString("hex"),
            "8c045b44b066c4391e3a10d405a8b70f",
          );
        if (fields.sq === 16950)
          assert.equal(
            digest.toString("hex"),
            "29f073ee3725646c5dbd6588c4236d1e",
          );
        assert.deepEqual(fields.pv, [1, 0]);
        const state = fields.mt === "meta" || fields.mt === "status";
        assert.equal(header, state ? 0x33 : qos ? 0x32 : 0x30);
        if (state) {
          assert.equal(fields.did, "CR1-000017");
          assert.equal(fields.b, boot);
        }
        const suffix =
          fields.mt === "tlm"
            ? fields.h
              ? "tlm/hist"
              : "tlm/live"
            : fields.mt;
        assert.equal(topic, prefix + suffix);
        timeline.push(
          state
            ? String(fields.ev ?? fields.mt)
            : [suffix, fields.b, fields.sq, qos].join("/"),
        );
        if (!qos) {
          assert.equal(suffix, "tlm/live");
          return;
        }
        const ack = Buffer.of(0x40, 2, 0, packetId);
        if (state) {
          if (fault === "trailing" && fields.ev === "shutdown") {
            socket.write(Buffer.concat([ack, Buffer.of(0xe0, 0)]));
            return;
          }
          socket.write(ack);
          return;
        }
        if (fault === "withhold") {
          socket.end(ack);
          return;
        }
        if (fault === "reject") {
          socket.end(Buffer.of(0x40, 3, 0, packetId, 0x87));
          return;
        }
        const reply = replyTo(
          payload,
          fault === "quarantine" || fault === "held-puback",
        );
        if (fault === "held-puback") {
          socket.write(delivery(version, reply, ++receipts));
          return;
        }
        if (fault === "retained") {
          socket.write(ack);
          socket.end(delivery(version, reply, 1, 0x33));
          return;
        }
        if (fault === "wrong-digest") {
          socket.write(ack);
          const wrong = Buffer.from(reply);
          wrong[wrong.length - 1] = wrong.readUInt8(wrong.length - 1) ^ 1;
          socket.end(delivery(version, wrong, 2));
          return;
        }
        const receipt = delivery(version, reply, ++receipts);

        // Exercise either order and split Remaining Length from the body.
        const pair = Buffer.concat(
          packetId % 2 ? [ack, receipt] : [receipt, ack],
        );
        socket.write(pair.subarray(0, 2));
        socket.write(pair.subarray(2));
      }
      let receiptAcksForConnection = 0;
      socket.on("data", (bytes: Buffer) => {
        pending = Buffer.concat([pending, bytes]);
        while (pending.length >= 2) {
          const size = pending.readUInt8(1);
          const start = size < 128 ? 2 : 3;
          if (pending.length < start) return;
          const end =
            start +
            (size < 128 ? size : size - 128 + pending.readUInt8(2) * 128);
          assert.ok(end <= 1024);
          if (pending.length < end) return;
          packets.push(hash("sha256", pending.subarray(0, end)));
          consume(pending.readUInt8(0), pending.subarray(start, end));
          pending = pending.subarray(end);
        }
      });
    },
  );
  broker.listen(0, "127.0.0.1");
  await once(broker, "listening");
  const address = broker.address();
  assert.ok(address && typeof address !== "string");
  return {
    target: { version, port: address.port, ca: server.cert, ...client },
    timeline,
    packets,
    counts: () => ({ closed, disconnects, receiptAcks }),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => broker.close(() => resolve()));
    },
  };
}
