import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import { capture } from "./scenarios/capture.ts";
import { FaultError, faultSchema, planFaults } from "./scenarios/faults.ts";
import {
  buildFleet,
  FairFleet,
  FleetError,
  type FleetPolicy,
} from "./scenarios/fleet.ts";
import { ProfileError } from "./scenarios/profile.ts";
import { createPlayback, ScenarioError } from "./scenarios/route.ts";
import { BatchQueue } from "./session/batches.ts";
import { createPlaybackPacer } from "./session/pacing.ts";
import { DurableSpool, SpoolError } from "./session/spool.ts";
import {
  type ConnectionPolicy,
  type DeliveryReceipt,
  defaultTarget,
  SessionError,
  sessionDefaults,
  sessionLimits,
} from "./session/state.ts";
import { Codec8Frame, RecordError } from "./wire/codec8.ts";
import { encodeAvlRecord, encodeCodec8e } from "./wire/codec8e.ts";
import { CommandError } from "./wire/codec12.ts";
import { encodeCodec16 } from "./wire/codec16.ts";
import { encodeUdp, UdpError, udpIds } from "./wire/udp.ts";

const maxInput = 16 * 1024;

/**
 * Reviewed file/config failure categories; output must never include input contents or paths.
 */
type InputCategory =
  | "invalid-input-file"
  | "invalid-identity-file"
  | "input-too-large"
  | "invalid-json"
  | "input-unavailable"
  | "output-unavailable"
  | "invalid-run-config";

/**
 * Expected input failure distinct from programming defects and session errors.
 */
class InputError extends Error {
  readonly category: InputCategory;

  /** Stores only the fixed output category, without retaining an underlying private error. */
  constructor(category: InputCategory) {
    super(category);
    this.category = category;
  }
}

/**
 * Maps only filesystem errno failures to the supplied fixed input category.
 * Programming defects at the same boundary propagate for internal-error classification.
 */
function fileOperation<A>(operation: () => A, category: InputCategory): A {
  try {
    return operation();
  } catch (error) {
    if (
      error instanceof Error &&
      "errno" in error &&
      typeof error.errno === "number" &&
      "syscall" in error &&
      typeof error.syscall === "string"
    ) {
      throw new InputError(category);
    }
    throw error;
  }
}

/**
 * Emits only a reviewed category and maps expected input/session failures to CLI exit codes.
 * Unexpected defects report internal-error (1); invalid input is 2, session failure
 * is 3 and cancellation is 130. Never serializes arbitrary Error messages.
 */
function reportFailure(
  error: unknown,
  report: (category: string) => void,
): number {
  if (error instanceof InputError) {
    report(error.category);
    return 2;
  }
  if (error instanceof SpoolError) {
    report(error.category);
    return 4;
  }
  if (error instanceof ScenarioError) {
    report("invalid-scenario");
    return 2;
  }
  if (error instanceof ProfileError) {
    report("invalid-profile");
    return 2;
  }
  if (error instanceof CommandError) {
    report("invalid-command");
    return 3;
  }
  if (error instanceof RecordError) {
    report("invalid-record");
    return 2;
  }
  if (error instanceof UdpError) {
    report("invalid-udp");
    return 2;
  }
  if (error instanceof FleetError) {
    report(error.category);
    return error.category === "fleet-overflow" ? 4 : 2;
  }
  if (error instanceof FaultError) {
    report("invalid-faults");
    return 2;
  }
  if (error instanceof SessionError) {
    report(error.category);
    if (error.category === "cancelled") return 130;
    return error.category === "invalid-session" ? 2 : 3;
  }
  report("internal-error");
  return 1;
}

/**
 * Reads bounded strict UTF-8 JSON from a regular, non-symlink file (16 KiB by default).
 * Private identity files additionally require current-user ownership and no group/other
 * permissions. Always attempts descriptor cleanup; expected file/JSON failures
 * become InputError while programming defects propagate.
 */
function readInput(
  path: string,
  privateFile: boolean | "spool" = false,
  limit = maxInput,
): unknown {
  const fd = fileOperation(
    () =>
      openSync(
        path,
        constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
      ),
    "input-unavailable",
  );
  try {
    const stat = fileOperation(() => fstatSync(fd), "input-unavailable");
    if (!stat.isFile()) throw new InputError("invalid-input-file");
    if (
      privateFile &&
      ((stat.mode & 0o077) !== 0 ||
        stat.uid !== process.getuid?.() ||
        (privateFile === "spool" && stat.nlink !== 1))
    ) {
      throw new InputError("invalid-identity-file");
    }
    if (stat.size > limit) throw new InputError("input-too-large");
    const buffer = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const read = fileOperation(
        () => readSync(fd, buffer, offset, buffer.length - offset, null),
        "input-unavailable",
      );
      if (read === 0) break;
      offset += read;
    }
    if (offset > limit) throw new InputError("input-too-large");
    try {
      return JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          buffer.subarray(0, offset),
        ),
      );
    } catch (error) {
      if (
        error instanceof SyntaxError ||
        (error instanceof TypeError &&
          "code" in error &&
          error.code === "ERR_ENCODING_INVALID_ENCODED_DATA")
      ) {
        throw new InputError("invalid-json");
      }
      throw error;
    }
  } finally {
    fileOperation(() => closeSync(fd), "input-unavailable");
  }
}

/**
 * Runs offline validate/encode without loading transport or sending network traffic.
 * Encoding exclusively creates a mode-0600 output file; success is silent. Reports
 * fixed failure categories through report and returns the corresponding CLI exit code.
 */
export function run(
  args: string[],
  report: (category: string) => void,
): number {
  const [command, configFlag, input, outputFlag, output] = args;
  if (
    configFlag !== "--config" ||
    !input ||
    !(
      (command === "validate" && args.length === 3) ||
      (command === "encode" &&
        outputFlag === "--output" &&
        output &&
        args.length === 5)
    )
  ) {
    report("usage");
    return 2;
  }
  let frame: Buffer;
  try {
    const value = readInput(input);
    if (command === "validate" && validUdpConfig(value)) {
      const task = selectUdp(value);
      const identity = readIdentity(value, dirname(input), true);
      sessionLimits({ ...value.target, ...value.retry, identity });
      task.frames.forEach((frame, index) => {
        const ids = udpIds(value.packetId, value.avlPacketId, index);
        encodeUdp(frame, identity, ids.packetId, ids.avlPacketId);
      });
      return 0;
    }
    if (command === "validate" && validFleetConfig(value)) {
      const pinned = openPlaybackRoot(input, value);
      try {
        loadFleet(value, pinned.root);
        return 0;
      } finally {
        pinned.close();
      }
    }
    if (command === "validate" && validFaultConfig(value)) {
      const task = selectFault(value);
      const [identity, alternate] = readIdentitySelection(
        task.config,
        dirname(input),
        false,
        task.config.unregisteredDeviceId,
      );
      planFaults(task.frames, task.config.faults, identity, alternate);
      return 0;
    }
    if (command === "validate" && validPlaybackConfig(value)) {
      const pinned = openPlaybackRoot(input, value);
      try {
        readIdentity(value, pinned.root, true);
        loadPlayback(value, pinned.root);
        return 0;
      } finally {
        pinned.close();
      }
    }
    if (
      typeof value === "object" &&
      value !== null &&
      Object.hasOwn(value, "codec") &&
      (value as { codec: unknown }).codec === "16"
    ) {
      const { codec: _codec, ...record } = value as { codec: unknown };
      frame = encodeCodec16(record);
    } else {
      frame = encodeAvlRecord(value);
    }
  } catch (error) {
    return reportFailure(error, report);
  }
  if (command === "encode" && output) {
    try {
      fileOperation(
        () => writeFileSync(output, frame, { mode: 0o600, flag: "wx" }),
        "output-unavailable",
      );
    } catch (error) {
      return reportFailure(error, report);
    }
  }
  return 0;
}

/**
 * Version-1 file layout for one authorized device and one record.
 * The identity filename is resolved beside the config; record validation belongs
 * to wire, while target/retry admission belongs to session and transport.
 */
export type RunConfig = {
  schemaVersion: 1;
  identityFile: string;
  deviceId: string;
  target?: { transport: "tcp"; host: "127.0.0.1" | "::1"; port: number };
  connectionPolicy?: ConnectionPolicy;
  retry?: {
    ackDeadlineMs?: number;
    totalDeadlineMs?: number;
    maxAttempts?: number;
  };
  record: Record<string, unknown>;
};

const integer = { type: "integer" };

/**
 * Closed run-file schema; wire validates record contents and session validates numeric ranges.
 * Identity paths are restricted to a sibling filename before any private file is opened.
 */
export const runConfigSchema = {
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "identityFile", "deviceId", "record"],
  properties: {
    schemaVersion: { type: "integer", const: 1 },
    identityFile: {
      type: "string",
      pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}(?![\\s\\S])",
    },
    deviceId: {
      type: "string",
      pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}(?![\\s\\S])",
    },
    record: { type: "object" },
    target: {
      type: "object",
      additionalProperties: false,
      required: ["transport", "host", "port"],
      properties: {
        transport: { const: "tcp" },
        host: { enum: ["127.0.0.1", "::1", "tcp-ingestion"] },
        port: integer,
      } satisfies Record<keyof NonNullable<RunConfig["target"]>, object>,
    },
    connectionPolicy: { enum: ["single-batch", "persistent-compliant-peer"] },
    retry: {
      type: "object",
      additionalProperties: false,
      properties: {
        ackDeadlineMs: integer,
        totalDeadlineMs: integer,
        maxAttempts: integer,
      } satisfies Record<keyof NonNullable<RunConfig["retry"]>, object>,
    },
  } satisfies Record<keyof RunConfig, object>,
};

const validRunConfig = new Ajv2020({ ownProperties: true }).compile<RunConfig>(
  runConfigSchema,
);

/** Explicit fault input stays separate from ordinary delivery and durable playback configs. */
export type FaultRunConfig = Omit<RunConfig, "record" | "connectionPolicy"> & {
  records: Record<string, unknown>[];
  faults: unknown;
  unregisteredDeviceId?: string;
};
const {
  record: _faultRecord,
  connectionPolicy: _faultPolicy,
  ...faultCommon
} = runConfigSchema.properties;
const validFaultConfig = new Ajv2020({
  ownProperties: true,
}).compile<FaultRunConfig>({
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "identityFile", "deviceId", "records", "faults"],
  properties: {
    ...faultCommon,
    records: {
      type: "array",
      minItems: 1,
      maxItems: 16,
      items: { type: "object" },
    },
    faults: faultSchema,
    unregisteredDeviceId: runConfigSchema.properties.deviceId,
  },
});

/** Rejects malformed fault envelopes before admitting any encoded record or identity lookup. */
function selectFault(value: unknown) {
  if (!validFaultConfig(value)) throw new InputError("invalid-run-config");
  return {
    kind: "fault" as const,
    config: value,
    frames: value.records.map(encodeAvlRecord),
  };
}

/** UDP is an explicit loopback reference-peer config, never a FleetIQ compatibility transport. */
export type UdpRunConfig = Omit<
  RunConfig,
  "record" | "target" | "connectionPolicy"
> & {
  target: {
    transport: "udp";
    profile: "reference-peer";
    host: "127.0.0.1" | "::1";
    port: number;
  };
  packetId: number;
  avlPacketId: number;
  records: Record<string, unknown>[];
};
const udpConfigSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "schemaVersion",
    "identityFile",
    "deviceId",
    "target",
    "packetId",
    "avlPacketId",
    "records",
  ],
  properties: {
    ...faultCommon,
    target: {
      type: "object",
      additionalProperties: false,
      required: ["transport", "profile", "host", "port"],
      properties: {
        transport: { const: "udp" },
        profile: { const: "reference-peer" },
        host: { enum: ["127.0.0.1", "::1"] },
        port: { type: "integer", minimum: 1, maximum: 65535 },
      },
    },
    packetId: { type: "integer", minimum: 0, maximum: 65535 },
    avlPacketId: { type: "integer", minimum: 0, maximum: 255 },
    records: {
      type: "array",
      minItems: 1,
      maxItems: 16,
      items: { type: "object" },
    },
  },
};

let udpValidator: ((value: unknown) => value is UdpRunConfig) | undefined;

/** Compile this mode's closed schema only when UDP is selected; ordinary commands retain their startup budget. */
function validUdpConfig(value: unknown): value is UdpRunConfig {
  if (
    !value ||
    typeof value !== "object" ||
    !("target" in value) ||
    !value.target ||
    typeof value.target !== "object" ||
    !("transport" in value.target) ||
    value.target.transport !== "udp"
  )
    return false;
  udpValidator ??= new Ajv2020({ ownProperties: true }).compile<UdpRunConfig>(
    udpConfigSchema,
  );
  return udpValidator(value);
}

/** Encodes only validated record inputs; UDP framing stays wire-owned and identity remains file-only. */
function selectUdp(value: unknown) {
  if (!validUdpConfig(value)) throw new InputError("invalid-run-config");
  return {
    kind: "udp" as const,
    config: value,
    frames: value.records.map(encodeAvlRecord),
  };
}

/** Private fleet input uses one shared geometry/profile and explicit independent member seeds/clocks. */
export type FleetRunConfig = Omit<
  RunConfig,
  "record" | "deviceId" | "connectionPolicy"
> & {
  fleet: {
    profile: "product" | "reference-peer";
    maxConcurrent: number;
    authorizedReferencePeer?: boolean;
    retryDelayMs: number;
    maxQueuedBytes: number;
    routeFile: string;
    scenarioFile: string;
    profileFile: string;
    intervalMs: number;
    dropEvery: number;
    devices: {
      deviceId: string;
      seed: string;
      clockOffsetMs: number;
      driftPpm: number;
    }[];
  };
};
const { deviceId: _fleetDevice, ...fleetCommon } = faultCommon;
const validFleetConfig = new Ajv2020({
  ownProperties: true,
}).compile<FleetRunConfig>({
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "identityFile", "fleet"],
  properties: {
    ...fleetCommon,
    fleet: {
      type: "object",
      additionalProperties: false,
      required: [
        "profile",
        "maxConcurrent",
        "retryDelayMs",
        "maxQueuedBytes",
        "routeFile",
        "scenarioFile",
        "profileFile",
        "intervalMs",
        "dropEvery",
        "devices",
      ],
      properties: {
        profile: { enum: ["product", "reference-peer"] },
        maxConcurrent: { type: "integer", minimum: 1, maximum: 100 },
        authorizedReferencePeer: { type: "boolean" },
        retryDelayMs: { type: "integer", minimum: 0, maximum: 60000 },
        maxQueuedBytes: { type: "integer", minimum: 53, maximum: 16777216 },
        routeFile: runConfigSchema.properties.identityFile,
        scenarioFile: runConfigSchema.properties.identityFile,
        profileFile: runConfigSchema.properties.identityFile,
        intervalMs: { type: "integer", minimum: 1, maximum: 604800000 },
        dropEvery: { type: "integer", minimum: 0, maximum: 1000 },
        devices: {
          type: "array",
          minItems: 1,
          maxItems: 100,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["deviceId", "seed", "clockOffsetMs", "driftPpm"],
            properties: {
              deviceId: runConfigSchema.properties.deviceId,
              seed: {
                type: "string",
                pattern: "^[a-zA-Z0-9_-]{1,64}(?![\\s\\S])",
              },
              clockOffsetMs: {
                type: "integer",
                minimum: -86400000,
                maximum: 86400000,
              },
              driftPpm: { type: "integer", minimum: -1000, maximum: 1000 },
            },
          },
        },
      },
    },
  },
});

/** Rejects unknown fleet fields before private reads or transport loading. */
function selectFleet(value: unknown) {
  if (!validFleetConfig(value)) throw new InputError("invalid-run-config");
  return { kind: "fleet" as const, config: value };
}

/** Reads private inputs once, admits profile/identity policy, then prepares bounded independent captures. */
function loadFleet(config: FleetRunConfig, root: string) {
  const f = config.fleet;
  const identities = readInput(resolve(root, config.identityFile), "spool");
  if (
    !identities ||
    typeof identities !== "object" ||
    Array.isArray(identities)
  )
    throw new InputError("invalid-identity-file");
  const members = f.devices.map((m) => {
    const identity = (identities as Record<string, unknown>)[m.deviceId];
    if (
      typeof identity !== "string" ||
      identity.length !== 15 ||
      /[^0-9]/u.test(identity)
    )
      throw new InputError("invalid-identity-file");
    return { ...m, identity };
  });
  const policy: FleetPolicy = {
    profile: f.profile,
    maxConcurrent: f.maxConcurrent,
    maxAttempts: config.retry?.maxAttempts ?? sessionDefaults.maxAttempts,
    retryDelayMs: f.retryDelayMs,
    maxQueuedBytes: f.maxQueuedBytes,
  };
  new FairFleet(
    members.map((m) => ({ ...m, frames: [] })),
    policy,
  );
  const prepared = buildFleet(
    readInput(resolve(root, f.routeFile), "spool", 8 * 1024 * 1024),
    readInput(resolve(root, f.scenarioFile), "spool", 1024 * 1024),
    readInput(resolve(root, f.profileFile), "spool"),
    members,
    f.intervalMs,
    f.dropEvery,
    f.maxQueuedBytes,
  );
  return { prepared, policy };
}

/** Linux process high-water RSS, sampled descriptor count and actual CPU microseconds; no paths are returned. */
function fleetResources() {
  const cpu = process.cpuUsage();
  return {
    rssBytes: process.resourceUsage().maxRSS * 1024,
    openFds: readdirSync("/proc/self/fd").length,
    cpuUserUs: cpu.user,
    cpuSystemUs: cpu.system,
  };
}

/** Durable playback inputs are sibling private files; timing is explicit and queue state has its own directory. */
export type PlaybackRunConfig = Omit<RunConfig, "record"> & {
  playback: {
    routeFile: string;
    scenarioFile: string;
    profileFile: string;
    stateDirectory: string;
    intervalMs: number;
    sendIntervalMs: number;
    on: ("ignition" | "movement" | "stop")[];
    offlineUntilMs: number;
    timingProfile: "accelerated" | "real-time";
    maxRecords: number;
    maxFrameBytes: number;
    maxQueuedRecords: number;
    maxQueuedBytes: number;
    maxAgeMs: number;
  };
};
const { record: _record, ...commonRunProperties } = runConfigSchema.properties;
const filename = runConfigSchema.properties.identityFile;
const playbackKeys = [
  "routeFile",
  "scenarioFile",
  "profileFile",
  "stateDirectory",
  "intervalMs",
  "sendIntervalMs",
  "on",
  "offlineUntilMs",
  "timingProfile",
  "maxRecords",
  "maxFrameBytes",
  "maxQueuedRecords",
  "maxQueuedBytes",
  "maxAgeMs",
];
const validPlaybackConfig = new Ajv2020({
  ownProperties: true,
}).compile<PlaybackRunConfig>({
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "identityFile", "deviceId", "playback"],
  properties: {
    ...commonRunProperties,
    playback: {
      type: "object",
      additionalProperties: false,
      required: playbackKeys,
      properties: {
        routeFile: filename,
        scenarioFile: filename,
        profileFile: filename,
        stateDirectory: filename,
        intervalMs: integer,
        sendIntervalMs: integer,
        on: {
          type: "array",
          maxItems: 3,
          uniqueItems: true,
          items: { enum: ["ignition", "movement", "stop"] },
        },
        offlineUntilMs: integer,
        timingProfile: { enum: ["accelerated", "real-time"] },
        maxRecords: integer,
        maxFrameBytes: integer,
        maxQueuedRecords: integer,
        maxQueuedBytes: integer,
        maxAgeMs: integer,
      },
    },
  },
});

/** Selects a validated mode and preserves legacy record-before-identity validation order. */
function selectRun(value: unknown) {
  if (validRunConfig(value)) {
    const bytes = encodeAvlRecord(value.record);
    return {
      kind: "record" as const,
      config: value,
      frame:
        bytes[8] === 0x8e
          ? Codec8Frame.fromExtendedBytes(bytes)
          : Codec8Frame.fromBytes(bytes),
    };
  }
  if (validPlaybackConfig(value))
    return { kind: "playback" as const, config: value };
  throw new InputError("invalid-run-config");
}

const mqttTargetProperties = {
  version: { enum: ["3.1.1", "5.0"] },
  port: { type: "integer", minimum: 1, maximum: 65535 },
  ca: { type: "string", minLength: 1 },
  cert: { type: "string", minLength: 1 },
  key: { type: "string", minLength: 1 },
} satisfies Record<keyof import("./transport/mqtt.ts").MqttTarget, object>;

/** One fixed CANRover record, with no configurable identity or destination topic. */
type CanRoverConfig = import("./transport/mqtt.ts").MqttTarget & {
  action: "publish" | "resume";
};

let canRoverValidator:
  | ((value: unknown) => value is CanRoverConfig)
  | undefined;

/** Require a separately approved IPv4 loopback endpoint before opening any spool or socket. */
function selectCanRover(path: string, permission: string | undefined) {
  const value = readInput(path, "spool");
  canRoverValidator ??= new Ajv2020({
    ownProperties: true,
  }).compile<CanRoverConfig>({
    type: "object",
    additionalProperties: false,
    required: ["action", "version", "port", "ca", "cert", "key"],
    properties: {
      action: { enum: ["publish", "resume"] },
      ...mqttTargetProperties,
    } satisfies Record<keyof CanRoverConfig, object>,
  });
  if (!canRoverValidator(value) || permission !== `127.0.0.1:${value.port}`)
    throw new InputError("invalid-run-config");
  return value;
}

/** Closed test campaign. The seed, identity, topic set and clock are never operator input. */
type QualificationConfig = import("./transport/mqtt.ts").MqttTarget & {
  scenario: import("./session/canrover-qualification.ts").QualificationCase;
};

let qualificationValidator:
  | ((value: unknown) => value is QualificationConfig)
  | undefined;

/** Deny mismatched targets before opening a journal or loading the TLS adapter. */
function selectQualification(path: string, permission: string | undefined) {
  const value = readInput(path, "spool");
  qualificationValidator ??= new Ajv2020({
    ownProperties: true,
  }).compile<QualificationConfig>({
    type: "object",
    additionalProperties: false,
    required: ["scenario", ...Object.keys(mqttTargetProperties)],
    properties: {
      ...mqttTargetProperties,
      scenario: {
        enum: [
          "live-first",
          "history-first",
          "offline-application",
          "journal-replay",
        ],
      },
    },
  });
  if (
    !qualificationValidator(value) ||
    permission !== `127.0.0.1:${value.port}`
  )
    throw new InputError("invalid-run-config");
  return value;
}

/** The provisional MQTT gateway binds a private epoch to the approved loopback broker. */
type MqttConfig = import("./transport/mqtt.ts").MqttTarget & {
  action: "init" | "publish" | "resume";
  epoch: string;
  count?: number;
};

let mqttValidator: ((value: unknown) => value is MqttConfig) | undefined;

/** Rejects unreviewed broker options, identities, or commands before loading network code. */
function selectMqtt(path: string, permission: string | undefined) {
  const value = readInput(path, "spool");
  mqttValidator ??= new Ajv2020({ ownProperties: true }).compile<MqttConfig>({
    type: "object",
    additionalProperties: false,
    required: ["action", "version", "port", "ca", "cert", "key", "epoch"],
    properties: {
      action: { enum: ["init", "publish", "resume"] },
      ...mqttTargetProperties,
      epoch: { type: "string", pattern: "^[0-9a-f]{16}$", maxLength: 16 },
      count: { type: "integer", minimum: -2147483648, maximum: 2147483647 },
    } satisfies Record<keyof MqttConfig, object>,
  });
  if (
    !mqttValidator(value) ||
    (value.action === "publish") !== "count" in value ||
    permission !== `127.0.0.1:${value.port}`
  )
    throw new InputError("invalid-run-config");
  return value;
}

/** Interrupts backoff without consuming a further attempt or leaving a timer alive. */
function waitForMqtt(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

/** Hashes normalized JSON inputs; only digests enter private checkpoint binding, never public receipts. */
function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Pins and verifies one private input directory so later sibling reads cannot follow a replaced parent. */
function openPlaybackRoot(
  path: string,
  config:
    | PlaybackRunConfig
    | FleetRunConfig
    | MqttConfig
    | CanRoverConfig
    | QualificationConfig,
) {
  const fd = fileOperation(
    () =>
      openSync(
        dirname(resolve(path)),
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      ),
    "input-unavailable",
  );
  try {
    const stat = fstatSync(fd);
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700)
      throw new InputError("invalid-input-file");
    const root = `/proc/self/fd/${fd}`;
    if (
      digest(readInput(resolve(root, basename(path)), "spool")) !==
      digest(config)
    )
      throw new InputError("invalid-run-config");
    return { root, close: () => closeSync(fd) };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Reads one private device identity and preserves fixed-category classification for expected file failures. */
function readIdentity(
  config: Pick<RunConfig, "identityFile" | "deviceId">,
  root: string,
  strict = false,
): string {
  return readIdentitySelection(config, root, strict)[0];
}

/** Reads one private snapshot with exactly the primary and optional distinct fault selection; rejects unused or malformed entries. */
function readIdentitySelection(
  config: Pick<RunConfig, "identityFile" | "deviceId">,
  root: string,
  strict = false,
  alternateId?: string,
): readonly [string, string | undefined] {
  try {
    const identities = readInput(
      resolve(root, config.identityFile),
      strict ? "spool" : true,
    );
    const selected =
      alternateId === undefined
        ? [config.deviceId]
        : [config.deviceId, alternateId];
    if (
      identities === null ||
      typeof identities !== "object" ||
      Array.isArray(identities) ||
      new Set(selected).size !== selected.length ||
      Object.keys(identities).length !== selected.length ||
      !selected.every((id) => Object.hasOwn(identities, id))
    )
      throw new InputError("invalid-identity-file");

    // Both selections are validated from this single read; alternate lookup cannot reopen changed bytes.
    const values = selected.map((id) => {
      const value = (identities as Record<string, unknown>)[id];
      if (
        typeof value !== "string" ||
        value.length !== 15 ||
        /[^0-9]/u.test(value)
      )
        throw new InputError("invalid-identity-file");
      return value;
    });
    const primary = values[0];
    if (primary === undefined) throw new InputError("invalid-identity-file");
    return [primary, values[1]];
  } catch (error) {
    if (error instanceof InputError)
      throw new InputError("invalid-identity-file");
    throw error;
  }
}

/** Validates private playback inputs and queue policy without creating state or loading transport. */
function loadPlayback(config: PlaybackRunConfig, root: string) {
  const p = config.playback;
  const scenario = readInput(
    resolve(root, p.scenarioFile),
    "spool",
    1024 * 1024,
  );
  const route = readInput(resolve(root, p.routeFile), "spool", 8 * 1024 * 1024);
  const profile = readInput(resolve(root, p.profileFile), "spool");
  const playback = createPlayback(route, scenario, profile);
  if (
    !Number.isSafeInteger(p.offlineUntilMs) ||
    p.offlineUntilMs < 0 ||
    p.offlineUntilMs > playback.durationMs
  )
    throw new InputError("invalid-run-config");
  const work = [
    ...capture(playback, {
      intervalMs: p.intervalMs,
      sendIntervalMs: p.sendIntervalMs,
      on: p.on,
    }),
  ].map((tick) => ({
    atMs: tick.atMs,
    frame:
      tick.type === "capture"
        ? Codec8Frame.fromExtendedBytes(encodeCodec8e(tick.record))
        : null,
  }));
  new BatchQueue(p);
  if (
    !Number.isSafeInteger(p.maxAgeMs) ||
    p.maxAgeMs < 1 ||
    p.maxAgeMs > 604800000 ||
    p.maxQueuedBytes < 4096
  )
    throw new InputError("invalid-run-config");
  return { work, scenario, route, profile };
}

/**
 * Runs bounded accelerated capture with durable-before-send and ACK-before-removal ordering.
 * Reconstructs the same schedule on resume and keeps real session deadlines separate.
 * Expected network outages retain capture; unexpected defects and storage failures stop the run.
 */
async function runPlayback(
  config: PlaybackRunConfig,
  root: string,
  identity: string,
  resume: boolean,
  signal: AbortSignal,
  withSender: typeof import("./transport/tcp.ts").withBatchSender,
  acknowledge: (receipt: DeliveryReceipt) => void,
): Promise<number> {
  const p = config.playback;
  const { work, scenario, route, profile } = loadPlayback(config, root);
  const binding = {
    config: digest(config),
    scenario: digest(scenario),
    route: digest(route),
    profile: digest(profile),
    identity: digest(identity),
    schedule: digest(
      work.map((item) => ({
        atMs: item.atMs,
        hex: item.frame?.snapshot().bytes.toString("hex") ?? null,
      })),
    ),
  };
  const options = {
    host: config.target?.host ?? defaultTarget.host,
    port: config.target?.port ?? defaultTarget.port,
    ...config.retry,
    connectionPolicy: config.connectionPolicy,
    identity,
    signal,
  };
  const budget = sessionLimits(options);
  const { FileStore } = await import("./storage/spool.ts");
  const store = new FileStore(resolve(root, p.stateDirectory));
  try {
    const spool = new DurableSpool(store, binding, work, p, resume);
    const pacer =
      p.timingProfile === "real-time"
        ? createPlaybackPacer(
            spool.stats.atMs,
            budget,
            (ms) => new Promise<void>((done) => setTimeout(done, ms)),
          )
        : undefined;
    try {
      const recordCount = await withSender(
        { ...options, totalDeadlineMs: Math.ceil(budget.remaining()) },
        async (send) => {
          let last: SessionError | undefined;
          let blocked = false;

          /** A failing count/refusal blocks further sends this run; ordinary outage may retry at the next send tick. */
          async function drain(): Promise<void> {
            for (let frame = spool.prepare(); frame; frame = spool.prepare()) {
              try {
                await send(frame);
                spool.acknowledge(frame);
              } catch (error) {
                if (
                  !(error instanceof SessionError) ||
                  error.category === "cancelled" ||
                  error.category === "run-timeout" ||
                  error.category === "invalid-session"
                )
                  throw error;
                last = error;
                blocked = [
                  "login-refused",
                  "ack-count",
                  "unexpected-reply",
                ].includes(error.category);
                return;
              }
            }
          }

          if (resume && spool.stats.atMs >= p.offlineUntilMs) await drain();
          while (spool.stats.cursor < work.length) {
            if (signal.aborted) throw new SessionError("cancelled");
            budget.remaining();
            const next = work[spool.stats.cursor];
            if (!next) throw new SessionError("invalid-session");
            if (pacer) await pacer.waitUntil(next.atMs);
            const sendDue = spool.advance();
            if (sendDue && spool.stats.atMs >= p.offlineUntilMs && !blocked)
              await drain();
            await new Promise<void>((done) => setImmediate(done));
          }
          if (signal.aborted) throw new SessionError("cancelled");
          if (spool.stats.queued)
            throw last ?? new SessionError("connection-closed");
          return spool.stats.acknowledged;
        },
      );
      acknowledge({ status: "acknowledged", recordCount });
      return 0;
    } catch (error) {
      if (error instanceof SessionError && error.category === "cancelled")
        spool.cancel();
      throw error;
    }
  } finally {
    store.close();
  }
}

/**
 * Validates run config, record and private identity before lazily loading transport.
 * Preserves ordinary delivery/playback and requires the explicit fault command for mutations.
 * Calls acknowledge only after a matching delivery ACK; fault observations use a separate callback.
 * Returns a CLI exit code and reports fixed categories;
 * no receipt asserts downstream projection or browser acceptance.
 */
export async function runTcp(
  args: string[],
  report: (category: string) => void,
  signal: AbortSignal,
  acknowledge: (receipt: DeliveryReceipt) => void = () => {},
  observeFault: (
    receipt: import("./transport/tcp.ts").FaultReceipt,
  ) => void = () => {},
  observeFleet: (
    receipt:
      | import("./transport/fleet.ts").FleetResult
      | { status: "fleet-rejected"; overflows: 1 },
  ) => void = () => {},
  observeMqtt: (
    result: Awaited<ReturnType<typeof import("./session/mqtt.ts").runMqtt>>,
  ) => void = () => {},
  observeBoot: (
    result: Awaited<
      ReturnType<typeof import("./session/canrover.ts").runCanRover>
    >,
  ) => void = () => {},
  observeQualification: (
    result: Awaited<
      ReturnType<
        typeof import("./session/canrover-qualification.ts").runQualification
      >
    >,
  ) => void = () => {},
): Promise<number> {
  const [, flag, path] = args;
  const requiresBrokerPermission =
    args[0] === "mqtt" ||
    args[0] === "canrover-boot" ||
    args[0] === "canrover-qualify";
  if (
    flag !== "--config" ||
    !path ||
    (requiresBrokerPermission
      ? args.length !== 5 || args[3] !== "--allow-test-target"
      : args.length !== 3)
  ) {
    report("usage");
    return 2;
  }
  try {
    if (args[0] === "canrover-qualify") {
      const config = selectQualification(path, args[4]);
      const input = openPlaybackRoot(path, config);
      try {
        const { runQualification } = await import(
          "./session/canrover-qualification.ts"
        );
        const { MqttStore } = await import("./storage/mqtt.ts");
        const { exchangeQualification } = await import("./transport/mqtt.ts");
        const store = new MqttStore(
          resolve(input.root, "private-qualification"),
        );
        try {
          const result = await runQualification({
            scenario: config.scenario,
            signal,
            store,
            sha256: (bytes) => createHash("sha256").update(bytes).digest("hex"),
            exchange: (attempt) => exchangeQualification(config, attempt),
          });
          observeQualification(result);
          if (result.status === "cancelled") return 130;
          return result.status === "complete" ? 0 : 3;
        } finally {
          store.close();
        }
      } finally {
        input.close();
      }
    }
    if (args[0] === "canrover-boot") {
      const config = selectCanRover(path, args[4]);
      const input = openPlaybackRoot(path, config);
      try {
        const { runCanRover } = await import("./session/canrover.ts");
        const { MqttStore } = await import("./storage/mqtt.ts");
        const { exchangeCanRover } = await import("./transport/mqtt.ts");
        const { canRoverClientId, canRoverEvent, canRoverAck } = await import(
          "./wire/canrover.ts"
        );
        const { version, port, ca, cert, key, action } = config;
        const store = new MqttStore(resolve(input.root, "private-canrover"));
        try {
          const result = await runCanRover({
            store,
            action,
            signal,
            binding: digest([
              canRoverClientId,
              canRoverEvent,
              canRoverAck,
              version,
              port,
              ca,
              cert,
              key,
            ]),
            exchange: (attempt) => exchangeCanRover(config, attempt),
          });
          observeBoot(result);
          if (result.status === "cancelled") return 130;
          return result.status === "accepted" ? 0 : 3;
        } finally {
          store.close();
        }
      } finally {
        input.close();
      }
    }
    if (args[0] === "mqtt") {
      const config = selectMqtt(path, args[4]);
      const input = openPlaybackRoot(path, config);
      try {
        const { runMqtt } = await import("./session/mqtt.ts");
        const { MqttStore } = await import("./storage/mqtt.ts");
        const { exchangeMqtt } = await import("./transport/mqtt.ts");
        const { mqttUplink, mqttReceipt, mqttClientId } = await import(
          "./wire/mqtt.ts"
        );
        const { version, port, ca, cert, key, action, count, epoch } = config;
        const store = new MqttStore(resolve(input.root, "private-mqtt"));
        try {
          const result = await runMqtt({
            store,
            action,
            count,
            epoch,
            signal,
            binding: digest([
              mqttClientId,
              mqttUplink,
              mqttReceipt,
              "gw01",
              version,
              port,
              ca,
              cert,
            ]),
            digest: (payload) => createHash("sha256").update(payload).digest(),
            wait: waitForMqtt,
            random: Math.random,
            exchange: (attempt) =>
              exchangeMqtt({ version, port, ca, cert, key }, attempt),
          });
          observeMqtt(result);
          if (result.status === "cancelled") return 130;
          return result.status === "parked" ? 3 : 0;
        } finally {
          store.close();
        }
      } finally {
        input.close();
      }
    }
    const value = readInput(path);
    const task =
      args[0] === "udp"
        ? selectUdp(value)
        : args[0] === "fault"
          ? selectFault(value)
          : args[0] === "fleet"
            ? selectFleet(value)
            : selectRun(value);
    const config = task.config;
    if (args[0] === "command-fixture" && task.kind !== "record")
      throw new InputError("invalid-run-config");
    if (args[0] === "resume" && task.kind !== "playback")
      throw new InputError("invalid-run-config");
    const inputRoot =
      task.kind === "playback" || task.kind === "fleet"
        ? openPlaybackRoot(path, task.config)
        : undefined;
    try {
      if (task.kind === "fleet") {
        const { prepared, policy } = loadFleet(
          task.config,
          inputRoot?.root ?? dirname(path),
        );
        const { runFleet } = await import("./transport/fleet.ts");
        const result = await runFleet(
          prepared,
          policy,
          {
            host: config.target?.host ?? defaultTarget.host,
            port: config.target?.port ?? defaultTarget.port,
            ...config.retry,
            signal,
            authorizedReferencePeer: task.config.fleet.authorizedReferencePeer,
          },
          fleetResources,
        );
        observeFleet(result);
        return result.status === "fleet-completed"
          ? 0
          : result.status === "fleet-cancelled"
            ? 130
            : 3;
      }
      const [identity, alternate] = readIdentitySelection(
        task.config,
        inputRoot?.root ?? dirname(path),
        Boolean(inputRoot) || task.kind === "udp",
        task.kind === "fault" ? task.config.unregisteredDeviceId : undefined,
      );
      if (task.kind === "udp") {
        const { sendUdp } = await import("./transport/udp.ts");
        const receipt = await sendUdp(task.frames, {
          ...task.config.target,
          ...task.config.retry,
          identity,
          signal,
          packetId: task.config.packetId,
          avlPacketId: task.config.avlPacketId,
        });
        acknowledge(receipt);
        return 0;
      }

      const { sendBatches, sendFaultBatches, withBatchSender } = await import(
        "./transport/tcp.ts"
      );
      if (task.kind === "fault") {
        const receipt = await sendFaultBatches(
          task.frames,
          task.config.faults,
          {
            host: config.target?.host ?? defaultTarget.host,
            port: config.target?.port ?? defaultTarget.port,
            ...config.retry,
            identity,
            signal,
            unregisteredIdentity: alternate,
          },
        );
        observeFault(receipt);
        return 0;
      }
      if (task.kind === "playback")
        return await runPlayback(
          task.config,
          inputRoot?.root ?? dirname(path),
          identity,
          args[0] === "resume",
          signal,
          withBatchSender,
          acknowledge,
        );
      const receipt = await sendBatches(
        [task.frame],
        {
          host: config.target?.host ?? defaultTarget.host,
          port: config.target?.port ?? defaultTarget.port,
          ...config.retry,
          connectionPolicy: task.config.connectionPolicy,
          identity,
          signal,
        },
        args[0] === "command-fixture" ? true : undefined,
      );
      acknowledge(receipt);
      return 0;
    } finally {
      inputRoot?.close();
    }
  } catch (error) {
    if (
      args[0] === "fleet" &&
      error instanceof FleetError &&
      error.category === "fleet-overflow"
    )
      observeFleet({ status: "fleet-rejected", overflows: 1 });
    return reportFailure(error, report);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const args = process.argv.slice(2);
  const report = (category: string) => process.stderr.write(`${category}\n`);
  if (
    args[0] === "command-fixture" ||
    args[0] === "run" ||
    args[0] === "mqtt" ||
    args[0] === "canrover-boot" ||
    args[0] === "canrover-qualify" ||
    args[0] === "resume" ||
    args[0] === "fault" ||
    args[0] === "fleet" ||
    args[0] === "udp"
  ) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    try {
      process.exitCode = await runTcp(
        args,
        report,
        controller.signal,
        (receipt) =>
          process.stdout.write(
            `${JSON.stringify({ status: receipt.status, recordCount: receipt.recordCount })}\n`,
          ),
        (receipt) =>
          process.stdout.write(
            `${JSON.stringify({ status: receipt.status, packets: receipt.packets, acknowledged: receipt.acknowledged, denied: receipt.denied, disconnected: receipt.disconnected })}\n`,
          ),
        (receipt) => process.stdout.write(`${JSON.stringify(receipt)}\n`),
        (result) => process.stdout.write(`${JSON.stringify(result)}\n`),
        (result) => process.stdout.write(`${JSON.stringify(result)}\n`),
        (result) => process.stdout.write(`${JSON.stringify(result)}\n`),
      );
    } finally {
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
    }
  } else {
    process.exitCode = run(args, report);
  }
}
