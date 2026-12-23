import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runTcp } from "../../src/cli.ts";

test("MQTT requires a private closed profile and explicit permission for its exact loopback port", async () => {
  const directory = mkdtempSync(join(tmpdir(), "mqtt-cli-"));
  const path = join(directory, "config.json");
  const config = {
    action: "init",
    epoch: "0001020304050607",
    version: "5.0",
    port: 18883,
    ca: "private-ca",
    cert: "private-cert",
    key: "private-key",
  };
  const errors: string[] = [];
  const run = (target: string) =>
    runTcp(
      ["mqtt", "--config", path, "--allow-test-target", target],
      (category) => errors.push(category),
      new AbortController().signal,
    );
  try {
    writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
    assert.equal(await run("127.0.0.1:18884"), 2);
    assert.deepEqual(errors, ["invalid-run-config"]);
    for (const extra of [
      { host: "localhost" },
      { version: "3" },
      { epoch: "abc" },
      { action: "publish" },
      { count: 1 },
      { action: "publish", count: 2147483648 },
    ]) {
      writeFileSync(path, JSON.stringify({ ...config, ...extra }));
      assert.equal(await run("127.0.0.1:18883"), 2);
      assert.equal(errors.at(-1), "invalid-run-config");
    }
    chmodSync(path, 0o644);
    assert.equal(await run("127.0.0.1:18883"), 2);
    assert.equal(errors.at(-1), "invalid-identity-file");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const version of ["3.1.1", "5.0"] as const) {
  test(`the MQTT ${version} CLI resumes the same publication after death on either side of PUBACK and advances only on a receipt`, async (t) => {
    const { spawn } = await import("node:child_process");
    const { mqttBroker } = await import("../support/peers/mqtt.ts");
    const directory = mkdtempSync(join(tmpdir(), "mqtt-reboot-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "config.json");
    let child: import("node:child_process").ChildProcess | undefined;
    const peer = await mqttBroker(
      version,
      ["hold", "puback", "receipt", "early"],
      () => {
        child?.kill("SIGKILL");
      },
    );
    t.after(async () => {
      child?.kill("SIGKILL");
      await peer.close();
    });
    const checkpoint = () =>
      JSON.parse(
        JSON.parse(
          readFileSync(
            join(directory, "private-mqtt", "checkpoint.json"),
            "utf8",
          ),
        ).body,
      );
    const run = async (action: string, killAfterAck = false) => {
      writeFileSync(
        path,
        JSON.stringify({
          ...peer.target,
          action,
          epoch: "0001020304050607",
          count: action === "publish" ? -7 : undefined,
        }),
        { mode: 0o600 },
      );
      const proc = spawn(
        process.execPath,
        [
          "src/cli.ts",
          "mqtt",
          "--config",
          path,
          "--allow-test-target",
          `127.0.0.1:${peer.target.port}`,
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 8000,
          killSignal: "SIGKILL",
        },
      );
      child = proc;
      // The closed broker connection forces a durable outcome before retry backoff.
      if (killAfterAck) {
        const timer = setInterval(() => {
          if (checkpoint().puback === "accepted") {
            clearInterval(timer);
            proc.kill("SIGKILL");
          }
        }, 10);
        proc.once("close", () => clearInterval(timer));
      }
      let stdout = "",
        stderr = "";
      proc.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      proc.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      return new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
        stdout: string;
        stderr: string;
      }>((resolve, reject) => {
        proc.once("error", reject);
        proc.once("close", (code, signal) =>
          resolve({ code, signal, stdout, stderr }),
        );
      });
    };
    const init = await run("init");
    assert.equal(init.code, 0, init.stderr);
    assert.equal(JSON.parse(init.stdout).status, "initialized");
    assert.equal((await run("publish")).signal, "SIGKILL");
    assert.equal(checkpoint().attempts, 1);
    assert.equal(checkpoint().puback, "none");
    assert.equal(peer.publications.length, 1);
    assert.equal((await run("resume", true)).signal, "SIGKILL");
    assert.equal(checkpoint().attempts, 2);
    assert.equal(checkpoint().puback, "accepted");
    assert.equal(new Set(peer.packetIds).size, 2);
    const resumed = await run("resume");
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.deepEqual(JSON.parse(resumed.stdout), {
      status: "complete",
      attempts: 3,
      puback: "accepted",
    });
    assert.equal(new Set(peer.packetIds).size, 3);
    const next = await run("publish");
    assert.equal(next.code, 0, next.stderr);
    assert.deepEqual(JSON.parse(next.stdout), {
      status: "complete",
      attempts: 1,
      puback: "none",
    });
    // Platform MQTT v1 examples A, C. The identical count is a separate event after deletion.
    const a = "01000102030405060708090a0b0c0d0e0f0467773031fffffff9";
    assert.deepEqual(
      peer.publications.map((frame) => frame.toString("hex")),
      [a, a, a, "01000102030405060708090a0b0c0d0e100467773031fffffff9"],
    );
  });
}

test("3.1.1 preserves a cancelled reservation and retries broker-only acceptance until an application receipt", {
  timeout: 10000,
}, async (t) => {
  const { mqttBroker } = await import("../support/peers/mqtt.ts");
  const peer = await mqttBroker("3.1.1", ["puback", "receipt"]);
  t.after(peer.close);
  const dir = mkdtempSync(join(tmpdir(), "mqtt-cancel-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "input.json");
  const events: unknown[] = [];
  const errors: string[] = [];
  const run = (
    action: string,
    signal: AbortSignal,
    epoch = "0001020304050607",
  ) => {
    writeFileSync(
      path,
      JSON.stringify({
        ...peer.target,
        action,
        epoch,
        count: action === "publish" ? -7 : undefined,
      }),
      { mode: 0o600 },
    );
    return runTcp(
      [
        "mqtt",
        "--config",
        path,
        "--allow-test-target",
        `127.0.0.1:${peer.target.port}`,
      ],
      (category) => errors.push(category),
      signal,
      undefined,
      undefined,
      undefined,
      (result) => events.push(result),
    );
  };
  const signal = new AbortController().signal;
  assert.equal(await run("init", signal), 0);
  assert.equal(await run("publish", AbortSignal.abort()), 130);
  assert.equal(await run("resume", signal, "0001020304050608"), 4);
  assert.deepEqual(errors, ["spool-mismatch"]);
  assert.deepEqual(peer.publications, []);
  assert.equal(await run("resume", signal), 0);
  assert.deepEqual(events, [
    { status: "initialized", attempts: 0, puback: "none" },
    { status: "cancelled", attempts: 0, puback: "none" },
    { status: "complete", attempts: 2, puback: "accepted" },
  ]);
  assert.equal(new Set(peer.packetIds).size, 2);
  assert.equal(peer.publications.length, 2);
  assert.deepEqual(peer.publications[0], peer.publications[1]);
});
