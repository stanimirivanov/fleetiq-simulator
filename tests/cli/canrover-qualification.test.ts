import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { runTcp } from "../../src/cli.ts";
import { qualificationBroker } from "../support/peers/qualification.ts";

function privateInput(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "qualify-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "config.json");
  return {
    root,
    path,
    write: (value: unknown) =>
      writeFileSync(path, JSON.stringify(value), { mode: 0o600 }),
  };
}

test("qualification denies unapproved targets, public configuration, unknown cases and overridable identities before storage or network", async (t) => {
  const config = privateInput(t);
  const target = {
    version: "5.0",
    port: 18765,
    key: "opaque",
    cert: "opaque",
    ca: "opaque",
    scenario: "live-first",
  };
  const errors: string[] = [];
  const run = (endpoint = "127.0.0.1:18765") =>
    runTcp(
      [
        "canrover-qualify",
        "--config",
        config.path,
        "--allow-test-target",
        endpoint,
      ],
      (message) => errors.push(message),
      AbortSignal.abort(),
    );
  config.write(target);
  for (const endpoint of [
    "127.0.0.2:18765",
    "127.0.0.1:18766",
    "localhost:18765",
    "",
    "[::1]:18765",
  ]) {
    assert.equal(await run(endpoint), 2);
    assert.equal(errors.at(-1), "invalid-run-config");
  }
  for (const extra of [
    { topic: "elsewhere" },
    { scenario: "other" },
    { host: "localhost" },
    { action: "resume" },
    { did: "elsewhere" },
    { version: "3" },
    { seed: 1 },
  ]) {
    config.write({ ...target, ...extra });
    assert.equal(await run(), 2);
    assert.equal(errors.at(-1), "invalid-run-config");
  }
  config.write(target);
  chmodSync(config.path, 0o644);
  assert.equal(await run(), 2);
  assert.equal(errors.at(-1), "invalid-identity-file");
  assert.deepEqual(readdirSync(config.root), ["config.json"]);
});

const cases = {
  "live-first": {
    accepted: 5,
    connections: 1,
    order: [
      "will/412",
      "meta",
      "birth",
      "evt/412/1129/1",
      "evt/412/1130/1",
      "tlm/live/412/17102/0",
      "tlm/hist/412/17101/1",
      "tlm/hist/412/17102/1",
      "tlm/live/412/17103/1",
      "shutdown",
    ],
  },
  "history-first": {
    accepted: 5,
    connections: 1,
    order: [
      "will/412",
      "meta",
      "birth",
      "evt/412/1129/1",
      "evt/412/1130/1",
      "tlm/hist/412/17101/1",
      "tlm/hist/412/17102/1",
      "tlm/live/412/17102/0",
      "tlm/live/412/17103/1",
      "shutdown",
    ],
  },
  "offline-application": {
    accepted: 6,
    connections: 1,
    order: [
      "will/412",
      "meta",
      "birth",
      "evt/412/1129/1",
      "tlm/live/412/17191/1",
      "evt/412/1130/1",
      "alm/412/1131/1",
      "alm/412/1132/1",
      "change",
      "change",
      "diag/412/17192/1",
      "hb",
      "shutdown",
    ],
  },
  "journal-replay": {
    accepted: 8,
    connections: 3,
    order: [
      "will/411",
      "meta",
      "birth",
      "evt/411/1128/1",
      "tlm/live/411/16950/1",
      "shutdown",
      "will/412",
      "meta",
      "birth",
      "evt/412/1129/1",
      "tlm/live/411/16950/1",
      "change",
      "evt/412/1130/1",
      "shutdown",
      "will/413",
      "meta",
      "birth",
      "evt/413/1131/1",
      "evt/413/1132/1",
      "tlm/live/413/0/1",
      "shutdown",
    ],
  },
};

async function invoke(path: string, port: number) {
  const child = spawn(
    process.execPath,
    [
      "src/cli.ts",
      "canrover-qualify",
      "--config",
      path,
      "--allow-test-target",
      `127.0.0.1:${port}`,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10000,
      killSignal: "SIGKILL",
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  return { code, stdout, stderr };
}

for (const version of ["3.1.1", "5.0"] as const) {
  for (const [scenario, { accepted, connections, order }] of Object.entries(
    cases,
  )) {
    test(
      version +
        " " +
        scenario +
        " repeats every MQTT byte from clean state with bounded CLI cleanup",
      async (t) => {
        const runs = [];
        for (let i = 0; i < 2; i++) {
          const peer = await qualificationBroker(version);
          t.after(peer.close);
          const config = privateInput(t);
          config.write({ ...peer.target, scenario });
          const result = await invoke(config.path, peer.target.port);
          assert.equal(result.code, 0);
          assert.ok(
            result.stdout ===
              `${JSON.stringify({ status: "complete", accepted })}\n`,
            "unexpected CLI output",
          );
          assert.ok(
            result.stderr === "" ||
              /^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n\(Use .*--trace-warnings .*\n$/.test(
                result.stderr,
              ),
            "unexpected diagnostic",
          );
          assert.deepEqual(peer.timeline, order);
          assert.deepEqual(peer.counts(), {
            closed: connections,
            disconnects: connections,
            receiptAcks: accepted,
          });
          runs.push(peer.packets);
        }
        assert.deepEqual(runs[0], runs[1]);
      },
    );
  }
}

test("failed TLS reports only a fixed disposition and refuses to replace the private journal", async (t) => {
  const config = privateInput(t);
  const peer = await qualificationBroker("5.0");
  t.after(peer.close);
  config.write({
    ...peer.target,
    key: "synthetic-invalid-credential",
    scenario: "live-first",
  });
  const result = await invoke(config.path, peer.target.port);
  assert.equal(result.code, 3);
  assert.ok(result.stdout === '{"status":"incomplete","accepted":0}\n');
  assert.ok(
    !result.stderr.includes("credential") &&
      !result.stderr.includes(config.path) &&
      !result.stderr.includes("-----"),
  );
  const again = await invoke(config.path, peer.target.port);
  assert.equal(again.code, 4);
  assert.ok(again.stdout === "" && again.stderr.includes("spool-exists"));
  assert.equal(peer.packets.length, 0);
});
