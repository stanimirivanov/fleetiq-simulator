import assert from "node:assert/strict";
import {
  chmodSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SpoolError } from "../../src/session/spool.ts";
import { MqttStore } from "../../src/storage/mqtt.ts";

test("the writer lock fences MQTT clones, rollback and lost checkpoints", () => {
  const root = mkdtempSync(join(tmpdir(), "mqtt-"));
  const dir = join(root, "original");
  const file = join(dir, "checkpoint.json");
  let store = new MqttStore(dir);
  try {
    assert.equal(store.read(), undefined);
    store.write("first");
    assert.throws(() => new MqttStore(dir), /spool-busy/);
    const old = readFileSync(file);
    store.write("next");
    store.close();
    const clone = join(root, "clone");
    cpSync(dir, clone, { recursive: true });
    chmodSync(clone, 0o700);
    store = new MqttStore(clone);
    assert.throws(() => store.read(), /spool-invalid/);
    store.close();
    store = new MqttStore(dir);
    assert.equal(store.read(), "next");
    writeFileSync(file, old);
    assert.throws(() => store.read(), /spool-invalid/);
    rmSync(file);
    assert.throws(() => store.read(), /spool-invalid/);
    store.close();
    assert.throws(() => store.read(), SpoolError);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("reopening an interrupted replacement accepts only its durable side and seals the next update", () => {
  for (const stage of ["before-rename", "after-rename", "after-sync"]) {
    const dir = mkdtempSync(join(tmpdir(), "mqtt-rename-"));
    let store = new MqttStore(dir);
    try {
      store.write("first");
      store.close();
      store = new MqttStore(dir, (point) => {
        if (point === stage) throw new SpoolError("spool-io");
      });
      assert.throws(() => store.write("second"), /spool-io/);
      store.close();
      store = new MqttStore(dir);
      assert.equal(
        store.read(),
        stage === "before-rename" ? "first" : "second",
      );
      store.write("last");
      assert.equal(store.read(), "last");
      store.close();
      rmSync(join(dir, "writer.sqlite"));
      store = new MqttStore(dir);
      assert.throws(() => store.read(), /spool-invalid/);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
