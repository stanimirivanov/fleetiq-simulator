import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { CanRoverQueues } from "../../../src/session/canrover-queues.ts";
import type { CheckpointStore } from "../../../src/session/spool.ts";
import { ackTopic, mixed } from "../wire/canrover.ts";

/** Reproduce the pinned E1 and T5 mixed receipt before either journal tick. */
export function confirmedPair(store: CheckpointStore) {
  const sha256 = (bytes: Buffer) => hash("sha256", bytes);
  const sender = new CanRoverQueues({
    store,
    sha256,
    start: { b: 412, e: 1129, t: 17192 },
  });
  sender.capture(["diag"]);
  const c = sender.connect();
  assert.ok(c);
  sender.grant(c, ackTopic, 1);
  const boot = sender.send();
  const diag = sender.send();
  assert.ok(boot && diag);
  assert.equal(
    sender.receive(c, {
      topic: ackTopic,
      retain: false,
      qos: 1,
      bytes: mixed,
    }).length,
    2,
  );
  sender.puback(c, boot.packetId);
  sender.puback(c, diag.packetId);
  return { sender, boot, diag };
}
