import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CanRoverQueues } from "../../src/session/canrover-queues.ts";
import { SpoolError } from "../../src/session/spool.ts";
import { MqttStore } from "../../src/storage/mqtt.ts";
import { confirmedPair } from "../support/playback/canrover.ts";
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
        const { sender, boot, diag } = confirmedPair(store);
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

test("the private spool replays T5 across process restart after E1 journals", () => {
  const dir = mkdtempSync(join(tmpdir(), "canrover-reboot-"));
  try {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(
      process.execPath,
      ["tests/support/processes/canrover-reboot.ts", dir],
      { env, timeout: 10000 },
    );
    assert.equal(run.status, 0);
    const store = new MqttStore(dir);
    try {
      const sender = new CanRoverQueues({ store, sha256, start: "reboot" });
      const c = sender.connect();
      assert.ok(c);
      sender.grant(c, ackTopic, 1);
      const event = sender.send();
      const diag = sender.send();
      assert.deepEqual([event?.ring, event?.b, event?.sq], ["e", 413, 1130]);
      assert.deepEqual([diag?.ring, diag?.b, diag?.sq], ["t", 412, 17192]);
      assert.deepEqual(
        sender
          .receive(c, { topic: ackTopic, retain: false, qos: 1, bytes: mixed })
          .map((x) => x.outcome),
        ["quarantined"],
      );
      assert.equal(sender.send(), undefined);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
