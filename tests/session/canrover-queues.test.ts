import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { test } from "node:test";
import { CanRoverQueues } from "../../src/session/canrover-queues.ts";
import {
  ackTopic,
  firstEntry,
  mixed,
  otherEntry,
  receipt,
} from "../support/wire/canrover.ts";

const prefix = "fms/v1/demo/dev/CR1-000017/";
const sha256 = (bytes: Buffer) => hash("sha256", bytes);
const start = { b: 412, e: 1129, t: 17192 };

function memory() {
  let body: string | undefined;
  return {
    read: () => body,
    write: (next: string) => {
      body = next;
    },
  };
}

function granted(sender: CanRoverQueues) {
  const connection = sender.connect();
  assert.ok(connection);
  assert.equal(sender.send(), undefined);
  sender.grant(connection, ackTopic, 1);
  return connection;
}

function take(sender: CanRoverQueues) {
  const sent = sender.send();
  assert.ok(sent);
  return sent;
}

test("E and T each interleave two kinds, serving E first only after a fresh receipt grant", () => {
  const sender = new CanRoverQueues({ store: memory(), sha256, start });
  assert.deepEqual(sender.capture(["diag", "alm", "tlm", "evt"]), []);
  assert.equal(sender.send(), undefined);
  granted(sender);
  const trace = [];
  for (let i = 0; i < 4; i++) {
    const { topic, qos, b, sq, h } = take(sender);
    trace.push([topic, qos, b, sq, h]);
  }
  assert.deepEqual(trace, [
    [`${prefix}evt`, 1, 412, 1129, undefined],
    [`${prefix}alm`, 1, 412, 1130, undefined],
    [`${prefix}evt`, 1, 412, 1131, undefined],
    [`${prefix}diag`, 1, 412, 17192, undefined],
  ]);
  assert.equal(sender.send(), undefined);
});

function deliver(sender: CanRoverQueues, connection: symbol, bytes: Buffer) {
  return sender.receive(connection, {
    topic: ackTopic,
    retain: false,
    qos: 1,
    bytes,
  });
}

test("mixed receipts are atomic before PUBACK and cannot settle a missing or unsent identity", () => {
  const store = memory();
  const sender = new CanRoverQueues({ store, sha256, start });
  sender.capture(["diag", "tlm", "tlm", "tlm"]);
  const connection = granted(sender);
  assert.deepEqual(deliver(sender, connection, mixed), []);
  const event = take(sender);
  take(sender);
  take(sender);
  take(sender);
  const durable = store.read();
  const wrongDigest = Buffer.from(firstEntry);
  wrongDigest[wrongDigest.length - 1] = 0;
  for (const invalid of [
    receipt(firstEntry, otherEntry, otherEntry),
    mixed.subarray(0, -1),
    receipt(wrongDigest),
  ]) {
    assert.deepEqual(deliver(sender, connection, invalid), []);
  }
  for (const change of [
    { topic: `${prefix}evt` },
    { qos: 0 },
    { retain: true },
  ]) {
    assert.deepEqual(
      sender.receive(connection, {
        topic: ackTopic,
        retain: false,
        qos: 1,
        bytes: mixed,
        ...change,
      }),
      [],
    );
  }
  assert.deepEqual(sender.status("e").pending, [1129]);
  assert.deepEqual(sender.status("t").pending, [17192, 17193, 17194]);
  assert.deepEqual(
    deliver(sender, connection, mixed).map((r) => r.outcome),
    ["accepted", "quarantined"],
  );
  assert.deepEqual(deliver(sender, connection, mixed), []);
  assert.equal(sender.status("e").oldest, 1130);
  assert.equal(sender.status("t").oldest, 17193);
  assert.deepEqual(sender.status("t").pending, [17193, 17194]);
  assert.equal(store.read(), durable);
  assert.equal(sender.send(), undefined);
  sender.puback(connection, event.packetId);
  assert.equal(take(sender).sq, 17195);
  assert.deepEqual(sender.status("t").pending, [17193, 17194, 17195]);
});

const origin = { b: 412, e: 6, t: 0 };

// Independent peer for the small sequence numbers in the platform #779 trace.
// Strip only the top-level history pair in these fixed examples before hashing.
function confirm(frame: {
  ring: string;
  b: number;
  sq: number;
  h?: boolean;
  payload: Buffer;
}) {
  const { ring, b, sq, h, payload } = frame;
  assert.ok(sq < 256 && b >= 256 && b < 65536);
  const flag = payload.indexOf(Buffer.of(0x61, 0x68, 0xf5));
  assert.equal(flag >= 0, h === true);
  const stable =
    flag < 0
      ? payload
      : Buffer.concat([
          Buffer.of(payload.readUInt8(0) - 1),
          payload.subarray(1, flag),
          payload.subarray(flag + 3),
        ]);
  return receipt(
    Buffer.concat([
      Buffer.of(0x85, 0x61, ring.charCodeAt(0), 0x19, b >> 8, b & 255),
      sq < 24 ? Buffer.of(sq) : Buffer.of(0x18, sq),
      Buffer.from("\x68accepted\x50"),
      Buffer.from(hash("sha256", stable), "hex").subarray(0, 16),
    ]),
  );
}

function hop(sender: CanRoverQueues, connection: symbol) {
  const sent = take(sender);
  sender.puback(connection, sent.packetId);
  return sent;
}

test("platform #779 sends both live copies but only T127 can earn a receipt before T0 closes", () => {
  const sender = new CanRoverQueues({ store: memory(), sha256, start: origin });
  sender.capture(Array(127).fill("tlm"));
  const c = granted(sender);
  assert.equal(deliver(sender, c, confirm(hop(sender, c))).length, 1);
  const zero = hop(sender, c);
  assert.equal(zero.sq, 0);
  for (let i = 1; i <= 125; i++) {
    const next = hop(sender, c);
    assert.equal(next.sq, i);
    assert.equal(deliver(sender, c, confirm(next)).length, 1);
  }

  // Capture T127 before draining the last queued batch. In the same tick the
  // peer confirms T126 before observing T127's live publication (#779 row 1).
  const copies = sender.capture(["tlm"]);
  const last = hop(sender, c);
  assert.equal(last.sq, 126);
  assert.equal(deliver(sender, c, confirm(last)).length, 1);
  const [live127] = copies;
  assert.ok(live127);
  assert.deepEqual(
    [live127.topic, live127.qos, live127.h, live127.sq],
    [`${prefix}tlm/live`, 0, undefined, 127],
  );
  assert.deepEqual(sender.status("t"), {
    unsent: [127],
    pending: [0],
    oldest: 0,
    backlog: true,
  });
  const [live128] = sender.capture(["tlm"]);
  assert.ok(live127 && live128);
  assert.deepEqual(
    [live127, live128].map((x) => [x.topic, x.qos, x.h, x.b, x.sq]),
    [
      [`${prefix}tlm/live`, 0, undefined, 412, 127],
      [`${prefix}tlm/live`, 0, undefined, 412, 128],
    ],
  );
  assert.deepEqual(sender.status("t").unsent, [127, 128]);
  assert.deepEqual(sender.status("t").pending, [0]);
  assert.deepEqual(deliver(sender, c, confirm(live127)), []);
  assert.deepEqual(deliver(sender, c, confirm(live128)), []);
  const hist127 = hop(sender, c);
  assert.deepEqual(
    [hist127.topic, hist127.qos, hist127.h, hist127.sq],
    [`${prefix}tlm/hist`, 1, true, 127],
  );
  assert.deepEqual(confirm(hist127), confirm(live127));
  assert.equal(sender.send(), undefined);
  assert.deepEqual(sender.status("t").pending, [0, 127]);
  assert.deepEqual(sender.status("t").unsent, [128]);
  assert.equal(sender.status("t").oldest, 0);
  sender.capture(["evt"]);
  const event = hop(sender, c);
  assert.deepEqual(
    [event.topic, event.qos, event.h, event.sq],
    [`${prefix}evt`, 1, undefined, 7],
  );
  assert.deepEqual(sender.status("e").pending, [7]);
  deliver(sender, c, confirm(zero));
  assert.equal(sender.status("t").oldest, 127);
  assert.deepEqual(sender.status("t").pending, [127]);
  const hist128 = hop(sender, c);
  assert.deepEqual(
    [hist128.topic, hist128.qos, hist128.h, hist128.sq],
    [`${prefix}tlm/hist`, 1, true, 128],
  );
  assert.deepEqual(sender.status("t").pending, [127, 128]);
  assert.deepEqual(sender.status("t").unsent, []);
  assert.equal(sender.status("t").backlog, false);
  assert.equal(deliver(sender, c, confirm(live128)).length, 1);
  assert.deepEqual(sender.status("t").pending, [127]);
  assert.equal(sender.status("t").oldest, 127);
  assert.equal(sender.send(), undefined);

  sender.disconnect(c);
  assert.equal(sender.connect(), undefined);
  sender.advanceTo(5000);
  const retry = sender.connect();
  assert.ok(retry);
  sender.grant(c, ackTopic, 1);
  assert.equal(sender.send(), undefined);
  sender.grant(retry, ackTopic, 1);
  assert.deepEqual(take(sender).payload, event.payload);
  const replay = take(sender);
  assert.deepEqual(
    [replay.topic, replay.qos, replay.h, replay.sq],
    [`${prefix}tlm/live`, 1, undefined, 127],
  );
  assert.deepEqual(replay.payload, live127.payload);
  assert.equal(sender.send(), undefined);
});

test("the oldest transmission sets the 120 second deadline even across progress and fresh grants", () => {
  const sender = new CanRoverQueues({ store: memory(), sha256, start: origin });
  sender.capture(["tlm", "diag"]);
  const c = granted(sender);
  deliver(sender, c, confirm(hop(sender, c)));
  sender.advanceTo(2000);
  const oldest = hop(sender, c);
  sender.advanceTo(60000);
  assert.equal(hop(sender, c).sq, 1);
  sender.advanceTo(121999);
  sender.capture(["alm"]);
  assert.equal(deliver(sender, c, confirm(hop(sender, c))).length, 1);
  sender.advanceTo(122000);
  assert.deepEqual(deliver(sender, c, confirm(oldest)), []);
  assert.equal(sender.send(), undefined);
  sender.advanceTo(126999);
  assert.equal(sender.connect(), undefined);
  sender.advanceTo(127000);
  const retry = granted(sender);
  assert.deepEqual(hop(sender, retry).payload, oldest.payload);
  const later = hop(sender, retry);
  assert.equal(deliver(sender, retry, confirm(later)).length, 1);
  sender.advanceTo(246999);
  assert.equal(sender.connect(), undefined);
  sender.advanceTo(257000);
  const third = granted(sender);
  assert.equal(deliver(sender, third, confirm(oldest)).length, 1);
  assert.equal(sender.status("t").oldest, 2);
  assert.equal(sender.send(), undefined);
});

test("grant and PUBACK expiry, refusals and sustained connections drive bounded jittered backoff", () => {
  const sender = new CanRoverQueues({
    store: memory(),
    sha256,
    start: origin,
    jitter: () => 1,
  });
  const first = sender.connect();
  assert.ok(first);
  sender.grant(first, ackTopic, 0);
  sender.grant(first, ackTopic, 1);
  assert.equal(sender.send(), undefined);
  sender.advanceTo(5999);
  assert.equal(sender.connect(), undefined);
  sender.advanceTo(6000);
  const second = sender.connect();
  assert.ok(second);
  sender.advanceTo(36000);
  sender.grant(second, ackTopic, 1);
  assert.equal(sender.send(), undefined);
  sender.advanceTo(48000);
  const c = granted(sender);
  deliver(sender, c, confirm(take(sender)));
  sender.advanceTo(78000);
  sender.capture(["tlm"]);
  assert.equal(sender.send(), undefined);
  let now = 78000;
  for (const wait of [
    24000, 48000, 96000, 192000, 384000, 768000, 1080000, 1080000,
  ]) {
    sender.advanceTo(now + wait - 1);
    assert.equal(sender.connect(), undefined);
    now += wait;
    sender.advanceTo(now);
    sender.disconnect(granted(sender));
  }
  now += 1080000;
  sender.advanceTo(now);
  const sustained = granted(sender);
  sender.advanceTo(now + 300000);
  sender.disconnect(sustained);
  sender.advanceTo(now + 306000);
  granted(sender);
  assert.throws(() => sender.advanceTo(1), /invalid-time/);
});

test("reboot replays only the unjournaled prefix at each independent 5 s and 60 s boundary", () => {
  for (const [ms, expected] of [
    [4999, ["e412/6", "e413/7", "t412/0", "t413/1"]],
    [5000, ["e413/7", "t412/0", "t413/1"]],
    [59999, ["e413/7", "t412/0", "t413/1"]],
    [60000, ["e413/7", "t413/1"]],
  ] as const) {
    const store = memory();
    const sender = new CanRoverQueues({ store, sha256, start: origin });
    sender.capture(["tlm"]);
    const c = granted(sender);
    const boot = hop(sender, c);
    const tlm = hop(sender, c);
    deliver(sender, c, confirm(boot));
    deliver(sender, c, confirm(tlm));
    sender.advanceTo(ms);

    const rebooted = new CanRoverQueues({ store, sha256, start: "reboot" });
    rebooted.capture(["diag"]);
    const grant = granted(rebooted);
    assert.deepEqual(deliver(rebooted, grant, confirm(tlm)), []);
    const trace = [];
    for (const _ of expected) {
      const row = hop(rebooted, grant);
      if (row.b === 412)
        assert.deepEqual(
          row.payload,
          row.ring === "e" ? boot.payload : tlm.payload,
        );
      trace.push(`${row.ring}${row.b}/${row.sq}`);
    }
    assert.deepEqual(trace, expected);
    assert.equal(rebooted.send(), undefined);
  }
});

test("a lost ring restarts at zero under a higher boot while the other epoch continues", () => {
  for (const reset of ["t", "e"] as const) {
    const store = memory();
    const before = new CanRoverQueues({
      store,
      sha256,
      start: { ...origin, e: 0 },
    });
    before.capture(["tlm"]);
    const c = granted(before);
    const oldE = hop(before, c);
    const oldT = hop(before, c);
    const sender = new CanRoverQueues({
      store,
      sha256,
      start: "reboot",
      reset,
    });
    sender.capture(["tlm"]);
    const next = granted(sender);
    const frames = [
      hop(sender, next),
      hop(sender, next),
      hop(sender, next),
      hop(sender, next),
    ];
    assert.deepEqual(
      frames.map((x) => [x.ring, x.b, x.sq]),
      reset === "t"
        ? [
            ["e", 412, 0],
            ["e", 413, 1],
            ["e", 413, 2],
            ["t", 413, 0],
          ]
        : [
            ["e", 413, 0],
            ["e", 413, 1],
            ["t", 412, 0],
            ["t", 413, 1],
          ],
    );
    const report = frames[reset === "t" ? 2 : 1];
    assert.ok(report);
    assert.ok(report.payload.includes("queue.reset"));
    assert.ok(report.payload.includes(`ringa${reset}`));
    assert.deepEqual(
      deliver(sender, next, confirm(reset === "t" ? oldT : oldE)),
      [],
    );
    const entries = frames.map((x) => confirm(x).subarray(20));
    assert.equal(
      deliver(sender, next, receipt(...entries.reverse())).length,
      4,
    );
    assert.deepEqual(sender.status("e").pending, []);
    assert.deepEqual(sender.status("t").pending, []);
  }
});

test("the 13 MB T and 1 MB E byte budgets reject overflow independently without overwriting", () => {
  const store = memory();
  const sender = new CanRoverQueues({
    store,
    sha256,
    start: { ...origin, e: 0 },
  });
  // T3 stable records cost 114, 115, 116 and 118 bytes across the four sq widths.
  sender.capture(Array(116634).fill("tlm"));
  const retained = store.read();
  assert.throws(() => sender.capture(["evt", "tlm"]), /spool-capacity/);
  assert.equal(store.read(), retained);
  // One 101-byte boot and 11,524 ordinary events of 89, 90 or 91 bytes fit E.
  sender.capture(Array(11524).fill("evt"));
  assert.throws(() => sender.capture(["evt"]), /spool-capacity/);
  assert.equal(sender.status("e").unsent.length, 11525);
  assert.equal(sender.status("t").unsent.length, 116634);
  const c = granted(sender);
  assert.equal(hop(sender, c).sq, 0);
});

test("failed provisioning, corrupt journals and exhausted u32 epochs cannot silently reuse identities", () => {
  const store = memory();
  const options = { store, sha256 };
  const reboot = () => new CanRoverQueues({ ...options, start: "reboot" });
  assert.throws(reboot, /spool-invalid/);
  for (const bad of [
    { ...origin, t: -1 },
    { ...origin, b: 1.5 },
    { ...origin, e: 2 ** 32 },
  ]) {
    assert.throws(
      () => new CanRoverQueues({ ...options, start: bad }),
      /spool-invalid/,
    );
  }
  assert.throws(
    () => new CanRoverQueues({ ...options, start: origin, inflight: 0 }),
    /spool-invalid/,
  );
  const sender = new CanRoverQueues({
    ...options,
    start: { ...origin, t: 0xffffffff },
  });
  sender.capture(["diag"]);
  assert.throws(() => sender.capture(["tlm"]), /spool-capacity/);
  assert.throws(
    () => new CanRoverQueues({ ...options, start: origin }),
    /spool-exists/,
  );
  const state = JSON.parse(store.read() ?? "");
  for (const bad of [
    "{",
    JSON.stringify({ ...state, version: "other" }),
    JSON.stringify({ ...state, extra: true }),
    JSON.stringify({ ...state, t: { next: 1, rows: [[412, "evt"]] } }),
    JSON.stringify({ ...state, t: { next: 0, rows: [[412, "diag"]] } }),
    JSON.stringify({
      ...state,
      t: {
        next: 2,
        rows: [
          [412, "tlm"],
          [411, "diag"],
        ],
      },
    }),
    JSON.stringify({
      ...state,
      e: {
        next: 2,
        rows: [
          [412, "boot"],
          [412, "boot"],
        ],
      },
    }),
    JSON.stringify({ ...state, e: { next: 1, rows: [[413, "boot"]] } }),
    JSON.stringify({ ...state, b: 0xffffffff }),
  ]) {
    store.write(bad);
    assert.throws(reboot, /spool-invalid/);
    assert.equal(store.read(), bad);
  }
});

test("both 128-position windows can fill independently through a single MQTT slot", () => {
  const sender = new CanRoverQueues({
    store: memory(),
    sha256,
    start: { ...origin, e: 0 },
    inflight: 1,
  });
  sender.capture(Array(128).fill("alm"));
  const c = granted(sender);
  const event = take(sender);
  assert.deepEqual(sender.capture(["tlm"]), []);
  assert.equal(sender.status("t").backlog, false);
  assert.deepEqual(sender.capture(["diag"]), []);
  const [live] = sender.capture(["tlm"]);
  assert.ok(live);
  assert.equal(live.qos, 0);
  assert.equal(sender.send(), undefined);
  sender.puback(c, event.packetId);
  sender.capture(Array(126).fill("diag"));
  for (let sq = 1; sq < 128; sq++) {
    const alarm = hop(sender, c);
    assert.deepEqual(
      [alarm.topic, alarm.sq, alarm.h],
      [`${prefix}alm`, sq, true],
    );
  }
  const telemetry = hop(sender, c);
  assert.equal(telemetry.sq, 0);
  for (let sq = 1; sq < 128; sq++) {
    const row = hop(sender, c);
    assert.deepEqual(
      [row.topic, row.sq, row.h],
      [sq === 2 ? `${prefix}tlm/hist` : `${prefix}diag`, sq, true],
    );
  }
  for (const ring of ["e", "t"] as const) {
    assert.deepEqual(sender.status(ring).unsent, [128]);
    assert.equal(sender.status(ring).pending.length, 128);
  }
  assert.equal(sender.send(), undefined);
  deliver(sender, c, confirm(telemetry));
  assert.equal(hop(sender, c).ring, "t");
  assert.equal(sender.send(), undefined);
  deliver(sender, c, confirm(event));
  assert.equal(hop(sender, c).ring, "e");
  assert.equal(sender.send(), undefined);
});

test("reboot forgets out-of-order confirmations even after a journal tick while reconnect skips them", () => {
  const store = memory();
  const sender = new CanRoverQueues({ store, sha256, start: origin });
  sender.capture(["tlm", "diag", "tlm"]);
  const c = granted(sender);
  const event = hop(sender, c);
  const first = hop(sender, c);
  const hole = hop(sender, c);
  const last = hop(sender, c);
  deliver(
    sender,
    c,
    receipt(...[event, last, first].map((row) => confirm(row).subarray(20))),
  );
  sender.advanceTo(60000);
  sender.disconnect(c);
  sender.advanceTo(65000);
  const retry = granted(sender);
  assert.deepEqual(hop(sender, retry).payload, hole.payload);
  assert.equal(sender.send(), undefined);
  const fresh = new CanRoverQueues({ store, sha256, start: "reboot" });
  const grant = granted(fresh);
  assert.equal(hop(fresh, grant).b, 413);
  assert.deepEqual(hop(fresh, grant).payload, hole.payload);
  assert.deepEqual(hop(fresh, grant).payload, last.payload);
  assert.equal(fresh.send(), undefined);
});

test("invalid capture kinds and absent connection handles cannot change the durable schedule or authorize sends", () => {
  const store = memory();
  const sender = new CanRoverQueues({ store, sha256, start: origin });
  const checkpoint = store.read();
  for (const kind of ["reset-e", "boot", "other"]) {
    assert.throws(
      () => Reflect.apply(sender.capture, sender, [[kind]]),
      /spool-invalid/,
    );
    assert.equal(store.read(), checkpoint);
  }
  Reflect.apply(sender.grant, sender, [undefined, ackTopic, 1]);
  assert.equal(sender.send(), undefined);
});

test("reboot restores a retained T backlog before any new capture or grant", () => {
  for (const count of [4, 5]) {
    const store = memory();
    const before = new CanRoverQueues({ store, sha256, start: origin });
    before.capture(Array(count).fill("tlm"));
    const sender = new CanRoverQueues({ store, sha256, start: "reboot" });
    const history = count === 5;
    assert.equal(sender.status("t").backlog, history);
    const c = granted(sender);
    assert.equal(hop(sender, c).b, 412);
    assert.equal(hop(sender, c).b, 413);
    for (let i = 0; i < count; i++) {
      const row = hop(sender, c);
      assert.deepEqual(
        [row.topic, row.h, row.sq],
        [
          history ? `${prefix}tlm/hist` : `${prefix}tlm/live`,
          history ? true : undefined,
          i,
        ],
      );
    }
    assert.equal(sender.status("t").backlog, false);
    assert.equal(sender.send(), undefined);
  }
});

test("failed jitter draws fence the expired connection and preserve the original spool", () => {
  for (const jitter of [
    () => Number.NaN,
    () => -2,
    () => {
      throw new Error("synthetic draw failure");
    },
  ]) {
    const store = memory();
    const sender = new CanRoverQueues({ store, sha256, start, jitter });
    sender.capture(["diag"]);
    const c = granted(sender);
    hop(sender, c);
    const original = store.read();
    assert.throws(
      () => sender.advanceTo(120000),
      /^RangeError: invalid-jitter$/,
    );
    assert.throws(
      () => deliver(sender, c, mixed),
      /^RangeError: invalid-jitter$/,
    );
    assert.throws(() => sender.send(), /^RangeError: invalid-jitter$/);
    assert.throws(() => sender.connect(), /^RangeError: invalid-jitter$/);
    assert.equal(store.read(), original);
  }
});
