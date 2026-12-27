import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { runTcp } from "../../src/cli.ts";
import {
  brokerAck,
  canRoverBroker,
  delivery,
  denial,
} from "../support/peers/canrover.ts";
import {
  boot,
  firstEntry,
  mixed,
  otherEntry,
  quarantine,
  receipt,
} from "../support/wire/canrover.ts";

function privateConfig(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "boot-cli-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "config.json");
  return {
    path,
    write: (config: unknown) =>
      writeFileSync(path, JSON.stringify(config), { mode: 0o600 }),
    state: () =>
      JSON.parse(
        JSON.parse(
          readFileSync(
            join(directory, "private-canrover", "checkpoint.json"),
            "utf8",
          ),
        ).body,
      ),
  };
}

test("CANRover requires explicit permission, a closed private config and a separate spool from the provisional gateway", async (t) => {
  const config = privateConfig(t);
  const target = {
    version: "5.0",
    port: 18883,
    ca: "ca",
    cert: "cert",
    key: "key",
  };
  const input = { ...target, action: "publish" };
  const errors: string[] = [];
  const run = (endpoint = "127.0.0.1:18883", mode = "canrover-boot") =>
    runTcp(
      [mode, "--config", config.path, "--allow-test-target", endpoint],
      (category) => errors.push(category),
      AbortSignal.abort(),
    );
  config.write(input);
  for (const endpoint of [
    "127.0.0.1:18884",
    "localhost:18883",
    "127.0.0.2:18883",
    "",
  ]) {
    assert.equal(await run(endpoint), 2);
    assert.equal(errors.at(-1), "invalid-run-config");
  }
  assert.equal(await run(undefined, "mqtt"), 2);
  for (const extra of [
    { host: "localhost" },
    { action: "init" },
    { version: "3" },
    { epoch: "0001020304050607" },
    { topic: "elsewhere" },
  ]) {
    config.write({ ...input, ...extra });
    assert.equal(await run(), 2);
    assert.equal(errors.at(-1), "invalid-run-config");
  }
  config.write(input);
  chmodSync(config.path, 0o644);
  assert.equal(await run(), 2);
  assert.equal(errors.at(-1), "invalid-identity-file");
  chmodSync(config.path, 0o600);
  assert.equal(await run(), 130);
  const pending = config.state();
  assert.equal(pending.pending.record, boot.publish_cbor_hex);
  assert.equal(await run(), 4);
  assert.equal(errors.at(-1), "spool-exists");
  config.write({ ...input, action: "resume", cert: "other" });
  assert.equal(await run(), 4);
  assert.equal(errors.at(-1), "spool-mismatch");
  config.write({ ...target, action: "init", epoch: "0001020304050607" });
  assert.equal(await run(undefined, "mqtt"), 0);
  assert.deepEqual(config.state(), pending);
});

function invoke(
  config: ReturnType<typeof privateConfig>,
  target: { port: number },
) {
  const child = spawn(
    process.execPath,
    [
      "src/cli.ts",
      "canrover-boot",
      "--config",
      config.path,
      "--allow-test-target",
      `127.0.0.1:${target.port}`,
    ],
    { stdio: ["ignore", "pipe", "pipe"], timeout: 8000, killSignal: "SIGKILL" },
  );
  let stdout = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  const done = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
  }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stdout }));
  });
  return { child, done };
}

for (const version of ["3.1.1", "5.0"] as const) {
  test(`CANRover ${version} replays frozen E1 through process death and invalid lists until the correct receipt`, async (t) => {
    const config = privateConfig(t);
    const wrong = Buffer.from(firstEntry);
    wrong[34] = wrong.readUInt8(34) ^ 1;

    // E1 encodes its sequence in two bytes. Keep the ring, boot and digest.
    const stale = Buffer.from(firstEntry);
    assert.equal(stale.readUInt16BE(7), 1129);
    stale.writeUInt16BE(1128, 7);
    const rejected = [
      receipt(wrong),
      receipt(stale),
      receipt(otherEntry),
      Buffer.alloc(513),
      receipt(firstEntry, quarantine),
      mixed.subarray(0, -1),
    ];
    let kill: () => void;
    const peer = await canRoverBroker(version, [
      {
        publish: () => {
          assert.equal(config.state().pending.record, boot.publish_cbor_hex);
          kill();
        },
      },
      { publish: (socket) => socket.end(brokerAck) },
      {
        publish: (socket) => socket.end(version === "5.0" ? denial : brokerAck),
      },
      {
        publish: (socket) => {
          socket.write(brokerAck);
          socket.write(delivery(version, rejected[0]));
        },
        acknowledged: (socket, id) => {
          assert.equal(config.state().pending.record, boot.publish_cbor_hex);
          const next = rejected[id];
          if (next) socket.write(delivery(version, next, id + 1));
          else socket.end();
        },
      },
      {
        publish: (socket) => socket.write(delivery(version)),
        acknowledged: (socket) => socket.end(brokerAck),
      },
    ]);
    t.after(peer.close);
    config.write({ ...peer.target, action: "publish" });
    const first = invoke(config, peer.target);
    kill = () => first.child.kill("SIGKILL");
    assert.equal((await first.done).signal, "SIGKILL");
    config.write({ ...peer.target, action: "resume" });
    const run = async (code: number, status: string, puback: string) => {
      const result = await invoke(config, peer.target).done;
      assert.equal(result.code, code);
      assert.deepEqual(JSON.parse(result.stdout), { status, puback });
    };
    await run(3, "pending", "accepted");
    await run(3, "pending", version === "5.0" ? "rejected" : "accepted");
    await run(3, "pending", "accepted");
    assert.deepEqual(peer.acknowledgements, [1, 2, 3, 4, 5, 6]);
    assert.equal(config.state().pending.record, boot.publish_cbor_hex);
    await run(0, "accepted", "accepted");
    assert.equal(config.state().pending, null);
    await run(0, "accepted", "none");
    assert.deepEqual(
      peer.publications.map((frame) => frame.toString("hex")),
      Array(5).fill(boot.publish_cbor_hex),
    );
  });

  test(`CANRover ${version} persists quarantine before PUBACK and never reports ingestion or republishes on restart`, async (t) => {
    const config = privateConfig(t);
    let kill: () => void;
    const peer = await canRoverBroker(version, [
      {
        publish: (socket) =>
          socket.write(delivery(version, receipt(quarantine))),
        acknowledged: () => kill(),
      },
    ]);
    t.after(peer.close);
    config.write({ ...peer.target, action: "publish" });
    const first = invoke(config, peer.target);
    kill = () => first.child.kill("SIGKILL");
    assert.equal((await first.done).signal, "SIGKILL");
    assert.deepEqual(peer.acknowledgements, [1]);
    assert.equal(config.state().pending, null);
    config.write({ ...peer.target, action: "resume" });
    const result = await invoke(config, peer.target).done;
    assert.equal(result.code, 3);
    assert.deepEqual(JSON.parse(result.stdout), {
      status: "quarantined",
      puback: "none",
    });
    assert.equal(peer.publications.length, 1);
  });
}
