import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type TLSSocket } from "node:tls";
import { ackTopic, boot, mixed } from "../wire/canrover.ts";
import { credentials } from "./mqtt-tls.ts";

const { server, client } = credentials("boot-publisher");
const hex = (text: string) => Buffer.from(text, "hex");
export const brokerAck = hex("40020002");
export const denial = hex("4003000287");

type Version = "5.0" | "3.1.1";
type Plan = {
  grant?: Buffer;
  publish?: (socket: TLSSocket) => void;
  acknowledged?: (socket: TLSSocket, id: number) => void;
};

// The controlled responder sends only synthetic bytes, independently of the sender.
export function delivery(
  version: Version,
  payload = mixed,
  id = 1,
  header = 0x32,
  topic = ackTopic,
) {
  const body = Buffer.concat([
    Buffer.of(0, topic.length),
    Buffer.from(topic),
    (header & 6) === 0 ? Buffer.alloc(0) : Buffer.of(0, id),
    version === "5.0" ? Buffer.of(0) : Buffer.alloc(0),
    payload,
  ]);
  const length = body.length;
  return Buffer.concat([
    length < 128
      ? Buffer.of(header, length)
      : Buffer.of(header, 128 + (length % 128), Math.floor(length / 128)),
    body,
  ]);
}

// Exact client bytes from OASIS MQTT §3.1, §3.8, §3.3 and the platform E1-boot vector.
// Match one complete request at a time even when TLS fragments or coalesces them.
export async function canRoverBroker(version: Version, plans: Plan[]) {
  const v5 = version === "5.0";
  const expected = [
    Buffer.concat([
      hex(
        v5
          ? "101f00044d515454050200b4082100012700000400000a"
          : "101600044d515454040200b4000a",
      ),
      Buffer.from("CR1-000017"),
    ]),
    Buffer.concat([
      hex(v5 ? "8224000100001e" : "82230001001e"),
      Buffer.from("fms/v1/demo/dev/CR1-000017/ack"),
      hex(v5 ? "09" : "01"),
    ]),
    Buffer.concat([
      hex(v5 ? "329601001e" : "329501001e"),
      Buffer.from("fms/v1/demo/dev/CR1-000017/evt"),
      hex(v5 ? "000200" : "0002"),
      hex(boot.publish_cbor_hex),
    ]),
  ];
  const sockets = new Set<TLSSocket>();
  const publications: Buffer[] = [];
  const acknowledgements: number[] = [];
  const broker = createServer(
    { ...server, ca: client.cert, requestCert: true, rejectUnauthorized: true },
    (socket) => {
      const plan = plans.shift();
      assert.ok(plan, "unexpected connection");
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => socket.destroy());
      let step = 0;
      let pending = Buffer.alloc(0);
      socket.on("data", (bytes: Buffer) => {
        pending = Buffer.concat([pending, bytes]);
        while (pending.length > 0) {
          const request = expected[step];
          const length = request?.length ?? 4;
          if (pending.length < length) return;
          const packet = pending.subarray(0, length);
          pending = pending.subarray(length);
          if (request)
            assert.ok(
              packet.equals(request),
              `unexpected client packet at step ${step}`,
            );
          switch (step++) {
            case 0:
              socket.write(hex(v5 ? "2003000000" : "20020000"));
              break;
            case 1:
              if (plan.grant) socket.end(plan.grant);
              else socket.write(hex(v5 ? "900400010001" : "9003000101"));
              break;
            case 2:
              publications.push(packet.subarray(v5 ? 38 : 37));
              assert.ok(plan.publish, "publication without an exact grant");
              plan.publish(socket);
              break;
            default: {
              assert.deepEqual(packet.subarray(0, 2), hex("4002"));
              const id = packet.readUInt16BE(2);
              acknowledgements.push(id);
              plan.acknowledged?.(socket, id);
            }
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
    acknowledgements,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => broker.close(() => resolve()));
    },
  };
}
