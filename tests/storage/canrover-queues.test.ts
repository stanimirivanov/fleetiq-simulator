import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CanRoverQueues } from "../../src/session/canrover-queues.ts";
import { SpoolError } from "../../src/session/spool.ts";
import { MqttStore } from "../../src/storage/mqtt.ts";
import { ackTopic, mixed } from "../support/wire/canrover.ts";

const sha256 = (bytes: Buffer) => hash("sha256", bytes);

test("a private spool reopens on exactly one side of either interrupted journal replacement", () => {
  for (const ms of [5000, 60000]) {
    for (const stage of ["before-rename", "after-rename", "after-sync"]) {
      const dir = mkdtempSync(join(tmpdir(), "canrover-queues-"));
      let interrupt = false;
      let store = new MqttStore(dir, (point) => {
        if (interrupt && point === stage) throw new SpoolError("spool-io");
      });
      try {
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
        if (ms === 60000) sender.advanceTo(5000);
        interrupt = true;
        assert.throws(() => sender.advanceTo(ms), /spool-io/);
        assert.throws(() => sender.capture(["tlm"]), /spool-io/);
        assert.throws(() => sender.send(), /spool-io/);
        store.close();
        store = new MqttStore(dir);
        const resumed = new CanRoverQueues({ store, sha256, start: "reboot" });
        const fresh = resumed.connect();
        assert.ok(fresh);
        resumed.grant(fresh, ackTopic, 1);
        if (ms === 5000 && stage === "before-rename")
          assert.deepEqual(resumed.send()?.payload, boot.payload);
        assert.equal(resumed.send()?.b, 413);
        if (ms === 5000 || stage === "before-rename")
          assert.deepEqual(resumed.send()?.payload, diag.payload);
        assert.equal(resumed.send(), undefined);
      } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});
