import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type TLSSocket } from "node:tls";

function credentials() {
  const cwd = mkdtempSync(join(tmpdir(), "mqtt-peer-"));
  const issue = (name: string) => {
    execFileSync(
      "openssl",
      [
        "req",
        "-new",
        "-nodes",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-days",
        "1",
        "-subj",
        `/CN=${name}`,
        "-addext",
        `subjectAltName=DNS:${name}`,
        "-keyout",
        "key",
        "-out",
        "cert",
      ],
      { cwd, stdio: "ignore", timeout: 5000 },
    );
    return {
      key: readFileSync(join(cwd, "key"), "utf8"),
      cert: readFileSync(join(cwd, "cert"), "utf8"),
    };
  };
  try {
    return { server: issue("localhost"), client: issue("publisher-a") };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const { server, client } = credentials();
const hex = (s: string) => Buffer.from(s, "hex");
const up = Buffer.from("fiq/v1/t/ta/c/ca/d/da/g/g1/up");
const topic = Buffer.from("fiq/v1/t/ta/c/ca/d/da/g/g1/receipt");

// Independent responder from platform contracts/mqtt/v1/README.md, Frozen bytes.
function respond(body: Buffer, v5: boolean, reply: string) {
  const receipt = Buffer.concat([
    hex("0101"),
    body.subarray(1, 17),
    createHash("sha256").update(body).digest(),
  ]);
  if (reply === "wrong-key") receipt[2] = receipt.readUInt8(2) ^ 1;
  if (reply === "wrong-digest") receipt[49] = receipt.readUInt8(49) ^ 1;
  const name =
    reply === "wrong-topic"
      ? Buffer.from("fiq/v1/t/tb/c/cb/d/db/g/g1/receipt")
      : topic;
  const packet = Buffer.concat([
    hex(v5 ? "32590022" : "32580022"),
    name,
    hex(v5 ? "002a00" : "002a"),
    receipt,
  ]);
  if (reply === "retained") packet[0] = 0x33;
  if (reply === "delivery-qos0") packet[0] = 0x30;
  if (reply === "zero-id") packet[39] = 0;
  if (reply === "properties") packet[40] = 1;
  if (reply === "short") {
    packet[1] = packet.readUInt8(1) - 1;
    return packet.subarray(0, -1);
  }
  if (reply === "trailing") {
    packet[1] = packet.readUInt8(1) + 1;
    return Buffer.concat([packet, hex("00")]);
  }
  return packet;
}

// Literal client packets follow OASIS MQTT 3.1.1 and 5.0 sections 3.1, 3.3 and 3.8.
export async function mqttBroker(
  version: "3.1.1" | "5.0",
  replies: string[],
  onPublish?: (reply: string, payload: Buffer) => void,
) {
  const v5 = version === "5.0";
  const packetIds: number[] = [];
  const publications: Buffer[] = [];
  const acknowledged = Promise.withResolvers<void>();
  const confirmed = new Map<string, Buffer>();
  const sockets = new Set<TLSSocket>();
  const broker = createServer(
    { ...server, ca: client.cert, requestCert: true, rejectUnauthorized: true },
    (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => socket.destroy());
      let pending = Buffer.alloc(0);
      let step = 0;
      socket.on("data", (bytes: Buffer) => {
        pending = Buffer.concat([pending, bytes]);
        while (pending.length >= 2) {
          const length = pending.readUInt8(1) + 2;
          if (pending.length < length) return;
          const packet = pending.subarray(0, length);
          pending = pending.subarray(length);
          switch (step++) {
            case 0:
              assert.deepEqual(
                packet,
                Buffer.concat([
                  hex(
                    v5
                      ? "101e00044d5154540502001e0821000127000004000009"
                      : "101500044d5154540402001e0009",
                  ),
                  Buffer.from("gateway-a"),
                ]),
              );
              if (replies[0] === "resumed")
                socket.end(hex(v5 ? "2003010000" : "20020100"));
              else if (replies[0] === "oversize") socket.end(hex("20ff07"));
              else if (replies[0] === "small")
                socket.end(hex("20080000052700000032"));
              else if (replies[0] === "max-qos-zero")
                socket.end(hex("20050000022400"));
              else if (replies[0] === "duplicate-limit")
                socket.end(hex("2009000006210001210002"));
              else if (replies[0] === "short-limit")
                socket.end(hex("200400000127"));
              else if (replies[0] === "bad-limit")
                socket.end(hex("2006000003210000"));
              else if (replies[0] === "unsolicited")
                socket.end(hex("40020002"));
              else
                socket.write(
                  hex(v5 ? "201000000d22000a21000127000004002500" : "20020000"),
                );
              break;
            case 1:
              assert.deepEqual(
                packet,
                Buffer.concat([
                  hex(v5 ? "82280001000022" : "822700010022"),
                  topic,
                  hex(v5 ? "09" : "01"),
                ]),
              );
              if (replies[0] === "qos0")
                socket.end(hex(v5 ? "900400010000" : "9003000100"));
              else if (replies[0] === "premature-ack")
                socket.write(
                  hex(v5 ? "90040001000140020002" : "900300010140020002"),
                );
              else socket.write(hex(v5 ? "900400010001" : "9003000101"));
              break;
            case 2: {
              const id = packet.subarray(4 + up.length, 6 + up.length);
              assert.ok(id.readUInt16BE() > 1);
              packetIds.push(id.readUInt16BE());
              const prefix = Buffer.concat([
                hex("001d"),
                up,
                id,
                hex(v5 ? "00" : ""),
              ]);
              assert.equal(packet[0], 0x32);
              assert.deepEqual(packet.subarray(2, 2 + prefix.length), prefix);
              const payload = packet.subarray(2 + prefix.length);
              publications.push(payload);
              const reply = replies.shift();
              assert.ok(reply, "unexpected publication");
              const ack = Buffer.concat([hex("4002"), id]);
              if (reply === "confirm") {
                const key = payload.subarray(1, 17).toString("hex");
                const first = confirmed.get(key) ?? payload;
                confirmed.set(key, first);
                if (first.equals(payload))
                  socket.write(Buffer.concat([ack, respond(first, v5, reply)]));
                else socket.end(ack);
              } else if (reply === "hold") onPublish?.(reply, payload);
              else if (reply === "disconnect") socket.destroy();
              else if (reply === "long-reason")
                socket.end(
                  Buffer.concat([
                    hex("40850100028780011f007d"),
                    Buffer.alloc(125, 97),
                  ]),
                );
              else if (reply === "reason")
                socket.end(hex("4008000287041f000178"));
              else if (reply === "user-property")
                socket.end(hex("400b0002100726000161000162"));
              else if (reply === "truncated-reason")
                socket.end(hex("4008000287041f000278"));
              else if (reply === "duplicate-reason")
                socket.end(hex("400a000287061f00001f0000"));
              else if (reply === "invalid-utf8")
                socket.end(hex("4008000287041f0001ff"));
              else if (reply === "unmatched") socket.end(hex("4003000210"));
              else if (reply === "rejected") socket.end(hex("400400028700"));
              else if (reply === "bad-ack") socket.end(hex("40020003"));
              else if (reply === "explicit") socket.end(hex("400400020000"));
              else if (reply === "puback") socket.end(ack);
              else if (reply === "lost")
                socket.write(ack, () => onPublish?.(reply, payload));
              else {
                if (reply !== "early") socket.write(ack);
                const response = respond(payload, v5, reply);
                if (reply === "split") {
                  socket.write(response.subarray(0, 1));
                  setImmediate(() => socket.write(response.subarray(1)));
                } else socket.write(response);
              }
              break;
            }
            default:
              assert.deepEqual(packet, hex("4002002a"));
              acknowledged.resolve();
          }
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
    publications,
    packetIds,
    receiptAck: acknowledged.promise,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => broker.close(() => resolve()));
    },
  };
}
