import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { fileURLToPath, pathToFileURL } from "node:url";

/** @typedef {{name: string, tests: string[], sources: string[], lines: number, branches: number}} CoverageGroup */

/** @type {CoverageGroup[]} */
export const groups = [
  {
    name: "wire",
    tests: [
      "tests/wire/fleetiq-tcp.test.ts",
      "tests/wire/mqtt.test.ts",
      "tests/wire/canrover.test.ts",
      "tests/wire/canrover-qualification.test.ts",
      "tests/wire/codec8.test.ts",
      "tests/wire/codec8-oracle.test.ts",
      "tests/wire/codec8e.test.ts",
      "tests/wire/codec16.test.ts",
      "tests/wire/codec12.test.ts",
      "tests/wire/udp.test.ts",
    ],
    sources: [
      "src/wire/fleetiq-can.ts",
      "src/wire/fleetiq-tcp.ts",
      "src/wire/mqtt.ts",
      "src/wire/canrover.ts",
      "src/wire/canrover-qualification.ts",
      "src/wire/canrover-queue.ts",
      "src/wire/codec8.ts",
      "src/wire/codec8e.ts",
      "src/wire/codec16.ts",
      "src/wire/codec12.ts",
      "src/wire/udp.ts",
    ],
    lines: 90,
    branches: 85,
  },
  {
    name: "scenarios",
    tests: [
      "tests/scenarios/route.test.ts",
      "tests/scenarios/capture.test.ts",
      "tests/scenarios/faults.test.ts",
      "tests/scenarios/fleet.test.ts",
    ],
    sources: [
      "src/scenarios/route.ts",
      "src/scenarios/profile.ts",
      "src/scenarios/capture.ts",
      "src/scenarios/clock.ts",
      "src/scenarios/faults.ts",
      "src/scenarios/fleet.ts",
    ],
    lines: 90,
    branches: 85,
  },
  {
    name: "session",
    tests: [
      "tests/transport/mqtt.test.ts",
      "tests/transport/canrover.test.ts",
      "tests/transport/canrover-qualification.test.ts",
      "tests/transport/tcp-acknowledgement.test.ts",
      "tests/transport/fleetiq-tcp.test.ts",
      "tests/transport/tcp-recovery.test.ts",
      "tests/transport/durable-tcp.test.ts",
      "tests/transport/tcp-deadlines.test.ts",
      "tests/session/mqtt.test.ts",
      "tests/session/canrover.test.ts",
      "tests/session/canrover-qualification.test.ts",
      "tests/session/canrover-queues.test.ts",
      "tests/session/canrover-recovery.test.ts",
      "tests/session/bounds.test.ts",
      "tests/session/pacing.test.ts",
      "tests/transport/compose-dns.test.ts",
      "tests/session/command-state.test.ts",
      "tests/transport/command-exchange.test.ts",
      "tests/session/batches.test.ts",
      "tests/session/spool.test.ts",
      "tests/transport/fault-tcp.test.ts",
      "tests/transport/fleet-tcp.test.ts",
      "tests/transport/udp.test.ts",
    ],
    sources: [
      "src/session/mqtt.ts",
      "src/session/canrover.ts",
      "src/session/canrover-qualification.ts",
      "src/session/canrover-queues.ts",
      "src/session/canrover-journal.ts",
      "src/session/canrover-window.ts",
      "src/session/state.ts",
      "src/session/pacing.ts",
      "src/session/command.ts",
      "src/transport/mqtt.ts",
      "src/transport/tcp.ts",
      "src/transport/fleetiq-tcp.ts",
      "src/session/fleetiq-tcp.ts",
      "src/transport/fleet.ts",
      "src/transport/udp.ts",
      "src/session/batches.ts",
      "src/session/spool.ts",
    ],
    lines: 90,
    branches: 85,
  },
  {
    name: "telemetry",
    tests: ["tests/telemetry/metrics.test.ts"],
    sources: ["src/telemetry.ts"],
    lines: 90,
    branches: 85,
  },
  {
    name: "storage",
    tests: [
      "tests/storage/canrover-queues.test.ts",
      "tests/storage/mqtt.test.ts",
      "tests/storage/spool.test.ts",
    ],
    sources: ["src/storage/mqtt.ts", "src/storage/spool.ts"],
    lines: 90,
    branches: 85,
  },
  {
    name: "cli",
    tests: [
      "tests/cli/mqtt.test.ts",
      "tests/cli/canrover.test.ts",
      "tests/cli/canrover-qualification.test.ts",
      "tests/cli/offline-encoding.test.ts",
      "tests/cli/configuration.test.ts",
      "tests/cli/identity-boundary.test.ts",
      "tests/cli/failure-reporting.test.ts",
      "tests/cli/delivery-receipts.test.ts",
      "tests/cli/playback-recovery.test.ts",
      "tests/cli/persistent-playback.test.ts",
      "tests/cli/process-interruption.test.ts",
      "tests/cli/faults.test.ts",
      "tests/cli/fleet.test.ts",
      "tests/cli/udp.test.ts",
      "tests/cli/command-fixture.test.ts",
    ],
    sources: ["src/cli.ts"],
    lines: 80,
    branches: 0,
  },
  {
    name: "packaging",
    tests: ["tests/packaging/image-deps.test.mjs"],
    sources: ["packaging/image-deps.mjs"],
    lines: 90,
    branches: 85,
  },
  {
    name: "tooling",
    tests: [
      "harness/tests/architecture/dependencies.test.mjs",
      "harness/tests/architecture/purity-effects.test.mjs",
      "harness/tests/architecture/diagnostics.test.mjs",
      "harness/tests/architecture/harness-boundary.test.mjs",
      "harness/tests/verification/comments.test.mjs",
      "harness/tests/verification/coverage.test.mjs",
      "harness/tests/qualification/fleet-bounds.test.mjs",
      "harness/tests/floor/preservation.test.mjs",
      "harness/tests/floor/controls.test.mjs",
      "harness/tests/floor/scripts.test.mjs",
      "harness/tests/floor/history.test.mjs",
      "harness/tests/floor/trusted-base.test.mjs",
      "harness/tests/floor/input-hygiene.test.mjs",
      "harness/tests/floor/relocation.test.mjs",
      "harness/tests/floor/command-transitions.test.mjs",
      "harness/tests/floor/retirement.test.mjs",
      "harness/tests/image/candidate-source.test.mjs",
      "harness/tests/image/layer-scanning.test.mjs",
      "harness/tests/image/workflow-runtime.test.mjs",
      "harness/tests/image/publication.test.mjs",
      "harness/tests/qualification/platform-decoder.test.mjs",
      "harness/tests/security/scanner.test.mjs",
      "harness/tests/security/audit.test.mjs",
      "harness/tests/floor/audit-transition.test.mjs",
      "harness/tests/architecture/transport-load.test.mjs",
      "harness/tests/verification/typecheck.test.mjs",
      "harness/tests/workflows/policy.test.mjs",
      "harness/tests/workflows/history-ownership.test.mjs",
      "harness/tests/workflows/platform.test.mjs",
      "harness/tests/workflows/pin-parity.test.mjs",
    ],
    sources: [],
    lines: 0,
    branches: 0,
  },
];

/**
 * Refuses omitted or duplicated suites and production files before execution.
 * Exact inventories keep unloaded sources from disappearing from the denominator.
 *
 * @param {CoverageGroup[]} plan
 * @param {string[]} tests
 * @param {string[]} sources
 */
export function checkInventory(plan, tests, sources) {
  const registeredTests = plan.flatMap((group) => group.tests);
  const registeredSources = plan.flatMap((group) => group.sources);
  const problems = [];
  if (new Set(plan.map((group) => group.name)).size !== plan.length)
    problems.push("duplicate-group");
  if (new Set(registeredTests).size !== registeredTests.length)
    problems.push("duplicate-suite");
  if (new Set(registeredSources).size !== registeredSources.length)
    problems.push("duplicate-source");
  if (
    JSON.stringify([...new Set(registeredTests)].sort()) !==
    JSON.stringify([...tests].sort())
  )
    problems.push("test-inventory");
  if (
    JSON.stringify([...new Set(registeredSources)].sort()) !==
    JSON.stringify([...sources].sort())
  )
    problems.push("source-inventory");
  return problems;
}

/**
 * Lists regular files recursively so new nested suites cannot escape discovery.
 * Unexpected filesystem entries fail the inventory rather than being ignored.
 *
 * @param {string} directory
 * @param {string} [prefix]
 * @returns {string[]}
 */
function listFiles(directory, prefix = "") {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = prefix + entry.name;
    if (entry.isDirectory())
      return listFiles(join(directory, entry.name), `${path}/`);
    if (!entry.isFile()) throw new Error("invalid-inventory-entry");
    return [path];
  });
}

/**
 * Runs one disjoint group through Node's native test runner. Coverage comes from
 * structured events, including inherited child-process coverage. The expected
 * source list is checked separately from the native percentage thresholds.
 *
 * @param {CoverageGroup} group
 * @param {string} [root]
 */
export async function runGroup(group, root = process.cwd()) {
  for (const path of [...group.tests, ...group.sources]) {
    if (!lstatSync(resolve(root, path)).isFile())
      throw new Error("missing-group-input");
  }
  const stream = run({
    cwd: root,
    execArgv: [],
    files: group.tests,
    coverage: group.sources.length > 0,
    coverageIncludeGlobs: group.sources,
    lineCoverage: group.lines,
    branchCoverage: group.branches,
  });
  let failed = false;

  /** @type {import("node:test").test.EventData.TestCoverage["summary"] | undefined} */
  let summary;
  stream.on("test:fail", () => {
    failed = true;
  });
  stream.on("test:coverage", (event) => {
    summary = event.summary;
  });
  const reporter = stream.compose(spec);
  reporter.pipe(process.stdout);
  await finished(reporter);
  if (group.sources.length > 0) {
    if (
      !summary ||
      JSON.stringify(
        summary.files.map((file) => relative(root, file.path)).sort(),
      ) !== JSON.stringify([...group.sources].sort())
    ) {
      process.stderr.write(
        `coverage-inventory group=${group.name}; Restore the expected source coverage.\n`,
      );
      return 1;
    }
    const totals = summary.totals;
    process.stdout.write(
      `coverage-group ${group.name} lines=${totals.coveredLineCount}/${totals.totalLineCount} branches=${totals.coveredBranchCount}/${totals.totalBranchCount}\n`,
    );
    if (
      totals.totalLineCount === 0 ||
      totals.coveredLinePercent < group.lines ||
      totals.coveredBranchPercent < group.branches
    ) {
      process.stderr.write(
        `coverage-threshold group=${group.name}; Add tests for the uncovered behavior.\n`,
      );
      return 1;
    }
  }
  return failed ? 1 : 0;
}

/**
 * Starts each group in a fresh process so its coverage cannot be pooled with
 * another group's result. Test-runner context is cleared for nested canaries.
 */
function main() {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const tests = [
    ...listFiles(join(root, "tests"), "tests/"),
    ...listFiles(join(root, "harness/tests"), "harness/tests/"),
  ].filter((file) => /\.test\.(ts|mjs)$/u.test(file));
  const sources = [
    ...listFiles(join(root, "src"), "src/").filter((file) =>
      file.endsWith(".ts"),
    ),
    ...listFiles(join(root, "packaging"), "packaging/").filter((file) =>
      file.endsWith(".mjs"),
    ),
  ];
  const problems = checkInventory(groups, tests, sources);
  if (problems.length) {
    process.stderr.write(
      `${problems.join("\n")}; Update the coverage group inventory.\n`,
    );
    return 1;
  }
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  for (const group of groups) {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.url), group.name],
      {
        cwd: root,
        env,
        stdio: "inherit",
        timeout: 120_000,
      },
    );
    if (result.status !== 0) return 1;
  }
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const name = process.argv[2];
    const group = groups.find((candidate) => candidate.name === name);
    if (name && !group) throw new Error("unknown-group");
    process.exitCode = group ? await runGroup(group) : main();
  } catch {
    process.stderr.write(
      "coverage-runner-error; Check the group inputs and pinned Node runtime.\n",
    );
    process.exitCode = 1;
  }
}
