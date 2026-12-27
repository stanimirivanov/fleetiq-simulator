import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { test } from "node:test";
import { CanRoverQueues } from "../../src/session/canrover-queues.ts";
import { ackTopic, receipt, stored } from "../support/wire/canrover.ts";

const sha256 = (bytes: Buffer) => hash("sha256", bytes);
const start = { b: 411, e: 0, t: 16950 };
const recover = "fms/v1/demo/dev/CR1-000017/recover";

function memory() {
  let body: string | undefined;
  return {
    read: () => body,
    write: (next: string) => {
      body = next;
    },
  };
}

function grant(sender: CanRoverQueues) {
  const c = sender.connect();
  assert.ok(c);
  assert.equal(sender.send(), undefined);
  sender.grant(c, ackTopic, 1);
  return c;
}

function hop(sender: CanRoverQueues, c: symbol) {
  const frame = sender.send();
  assert.ok(frame);
  sender.puback(c, frame.packetId);
  return frame;
}

function deliver(sender: CanRoverQueues, c: symbol, bytes: Buffer) {
  return sender.receive(c, { topic: ackTopic, retain: false, qos: 1, bytes });
}

// Independent synthetic peer for the pinned two-byte boot and these sequence widths.
function ack(
  frame: ReturnType<typeof hop>,
  outcome = "accepted",
  raw = frame.payload,
) {
  const { b, sq, ring } = frame;
  assert.ok(b >= 256 && b <= 65535 && sq <= 65535);
  return receipt(
    Buffer.concat([
      Buffer.of(0x85, 0x61, ring.charCodeAt(0), 0x19, b >> 8, b & 255),
      sq < 24
        ? Buffer.of(sq)
        : sq < 256
          ? Buffer.of(24, sq)
          : Buffer.of(25, sq >> 8, sq & 255),
      Buffer.of(0x60 + outcome.length),
      Buffer.from(outcome),
      Buffer.of(0x50),
      Buffer.from(sha256(raw).slice(0, 32), "hex"),
    ]),
  );
}

test("five connections with progress during T1's wait replace only the sixth send with normal recovery", () => {
  const sender = new CanRoverQueues({ store: memory(), sha256, start });
  sender.capture(["tlm"]);
  let now = 0;
  let original: Buffer | undefined;
  for (const delay of [5000, 10000, 20000, 40000, 80000]) {
    const c = grant(sender);
    if (!now) assert.equal(deliver(sender, c, ack(hop(sender, c))).length, 1);
    const frame = hop(sender, c);
    assert.ok(frame.topic.endsWith("/tlm/live"));
    original ??= frame.payload;
    assert.deepEqual(frame.payload, original);
    sender.advanceTo(now + 119999);
    sender.capture(["evt", "alm"]);
    for (const outcome of ["quarantined", "accepted"])
      assert.equal(deliver(sender, c, ack(hop(sender, c), outcome)).length, 1);
    assert.equal(sender.send(), undefined);
    now += 120000 + delay;
    sender.advanceTo(now - 1);
    assert.equal(sender.connect(), undefined);
    sender.advanceTo(now);
  }
  const c = grant(sender);
  const wrapped = hop(sender, c);
  assert.deepEqual(
    [wrapped.topic, wrapped.qos, wrapped.retain, wrapped.h],
    [recover, 1, false, undefined],
  );
  // T1 normal recovery from fleetiq-platform@07acebad, contracts/mqtt/canrover/v1/VERIFY.md.
  assert.equal(wrapped.payload.length, 182);
  assert.equal(
    sha256(wrapped.payload),
    "03788d4c1719f777011b3ce5ca961f591b82eb3a4aedf85421d5d685721ff122",
  );
  assert.deepEqual(deliver(sender, c, ack(wrapped)), []);
  assert.equal(
    deliver(sender, c, ack(wrapped, "accepted", original)).length,
    1,
  );
  assert.equal(sender.status("t").oldest, 16951);
});

test("a permanent encoding failure wraps a known or server-opaque stored header immediately and requires raw quarantine", () => {
  for (const version of [1, 2] as const) {
    const store = memory();
    const before = new CanRoverQueues({
      store,
      sha256,
      start: { ...start, t: 16952 },
    });
    before.captureUnencodable("t", version);
    const sender = new CanRoverQueues({ store, sha256, start: "reboot" });
    const c = grant(sender);
    hop(sender, c);
    hop(sender, c);
    const wrapped = hop(sender, c);
    const raw = Buffer.from(stored.digest_input_hex, "hex");
    raw[0] = version;
    const expected = Buffer.from(stored.recovery.recovery_cbor_hex, "hex");
    raw.copy(expected, expected.indexOf(Buffer.from(stored.header_hex, "hex")));
    Buffer.from(sha256(raw).slice(0, 32), "hex").copy(
      expected,
      expected.indexOf(Buffer.from(stored.receipt_digest_hex, "hex")),
    );
    assert.deepEqual(
      [wrapped.topic, wrapped.qos, wrapped.retain, wrapped.h],
      [recover, 1, false, undefined],
    );
    assert.deepEqual(wrapped.payload, expected);
    assert.deepEqual(deliver(sender, c, ack(wrapped, "accepted", raw)), []);
    assert.deepEqual(deliver(sender, c, ack(wrapped, "quarantined")), []);
    const known = Buffer.from(stored.receipt.receipt_cbor_hex, "hex");
    if (version === 2) assert.deepEqual(deliver(sender, c, known), []);
    assert.deepEqual(sender.status("t").pending, [16952]);
    assert.equal(
      deliver(
        sender,
        c,
        version === 1 ? known : ack(wrapped, "quarantined", raw),
      ).length,
      1,
    );
    assert.equal(sender.status("t").oldest, 16953);
  }
});

test("missed recovery holds oldest, permits E and live traffic, retries hourly and stops on a late quarantine", () => {
  const sender = new CanRoverQueues({
    store: memory(),
    sha256,
    start: { ...start, t: 16952 },
  });
  sender.captureUnencodable("t");
  const c = grant(sender);
  deliver(sender, c, ack(hop(sender, c)));
  const first = hop(sender, c);
  sender.advanceTo(119999);
  assert.equal(sender.status("t").reason, undefined);
  sender.advanceTo(120000);
  assert.equal(sender.status("t").reason, "queue.stuck");
  assert.deepEqual(sender.status("t").stuck, [16952]);
  assert.equal(sender.status("t").oldest, 16952);
  assert.equal(sender.capture(Array(128).fill("tlm")).length, 124);
  for (let i = 1; i < 128; i++) assert.equal(hop(sender, c).sq, 16952 + i);
  assert.equal(sender.send(), undefined);
  sender.advanceTo(3599999);
  sender.capture(["evt"]);
  const event = hop(sender, c);
  assert.equal(event.ring, "e");
  assert.equal(deliver(sender, c, ack(event)).length, 1);
  assert.equal(sender.send(), undefined);
  sender.advanceTo(3600000);
  assert.deepEqual(hop(sender, c).payload, first.payload);
  assert.equal(sender.send(), undefined);
  sender.advanceTo(7200000);
  assert.deepEqual(hop(sender, c).payload, first.payload);
  const late = Buffer.from(stored.receipt.receipt_cbor_hex, "hex");
  assert.equal(deliver(sender, c, late).length, 1);
  assert.equal(sender.status("t").reason, undefined);
  assert.equal(hop(sender, c).sq, 17080);
  assert.deepEqual(deliver(sender, c, late), []);
});

test("outages, PUBACKs and receipts for older sends never qualify a connection", () => {
  const sender = new CanRoverQueues({ store: memory(), sha256, start });
  sender.capture(["tlm"]);
  let now = 0;
  for (const delay of [5000, 10000, 20000, 40000, 80000, 160000]) {
    const c = grant(sender);
    const earlier = hop(sender, c);
    const current = hop(sender, c);
    assert.ok(current.topic.endsWith("/tlm/live"));
    assert.equal(deliver(sender, c, ack(earlier)).length, 1);
    sender.advanceTo(now + 60000);
    assert.equal(sender.send(), undefined);
    sender.capture(["evt"]);
    now += 120000 + delay;
    sender.advanceTo(now);
  }
});

test("the eleventh distinct recovery across E and T waits for the rolling day, while reboot resets the budget", () => {
  const store = memory();
  const sender = new CanRoverQueues({ store, sha256, start });
  const c = grant(sender);
  deliver(sender, c, ack(hop(sender, c)));
  sender.captureUnencodable("e");
  const e = hop(sender, c);
  sender.advanceTo(3600000);
  assert.deepEqual(hop(sender, c).payload, e.payload);
  sender.advanceTo(3601000);
  for (let i = 0; i < 10; i++) sender.captureUnencodable("t");
  for (let i = 0; i < 9; i++) assert.equal(hop(sender, c).sq, 16950 + i);
  assert.equal(sender.send(), undefined);
  assert.deepEqual(sender.status("t").stuck, [16959]);
  assert.equal(sender.status("t").pending.length, 9);
  sender.capture(["evt", "diag"]);
  const event = hop(sender, c);
  assert.equal(event.ring, "e");
  assert.equal(deliver(sender, c, ack(event)).length, 1);
  assert.equal(hop(sender, c).sq, 16960);

  // The repeated E record last used a slot at 1 h. Confirm it and the
  // nine others so the next slot opens exactly 24 h after that repeat.
  for (const [ring, first, count] of [
    ["e", 1, 1],
    ["t", 16950, 9],
  ] as const) {
    for (let sq = first; sq < first + count; sq++) {
      const raw = Buffer.from(stored.digest_input_hex, "hex");
      raw[1] = ring === "e" ? 1 : 3;
      raw.writeUInt32LE(sq, 8);
      assert.equal(
        deliver(sender, c, ack({ ...e, ring, sq }, "quarantined", raw)).length,
        1,
      );
    }
  }
  sender.advanceTo(86400000);
  assert.equal(sender.send(), undefined);
  const copy = memory();
  copy.write(store.read() ?? "");
  const fresh = new CanRoverQueues({ store: copy, sha256, start: "reboot" });
  const next = grant(fresh);
  assert.equal(hop(fresh, next).ring, "e");
  assert.equal(fresh.status("t").reason, undefined);
  assert.equal(hop(fresh, next).sq, 16959);

  sender.advanceTo(89999999);
  assert.equal(sender.send(), undefined);
  sender.advanceTo(90000000);
  const eleventh = hop(sender, c);
  assert.deepEqual([eleventh.topic, eleventh.sq], [recover, 16959]);
  assert.equal(sender.send(), undefined);
});

test("USB skip drops a stuck identity once, keeps the range across quarantine and reissues at 900 seconds or reconnect", () => {
  for (const reconnect of [false, true]) {
    const sender = new CanRoverQueues({
      store: memory(),
      sha256,
      start: { ...start, t: 16952 },
    });
    sender.captureUnencodable("t");
    let c = grant(sender);
    deliver(sender, c, ack(hop(sender, c)));
    hop(sender, c);
    assert.equal(sender.skipStuck("t", 16952), false);
    sender.advanceTo(120000);
    assert.equal(sender.skipStuck("t", 16952), true);
    assert.equal(sender.skipStuck("t", 16952), false);
    assert.deepEqual(
      deliver(sender, c, Buffer.from(stored.receipt.receipt_cbor_hex, "hex")),
      [],
    );
    const expected = { from: 16952, to: 16952, recs: 1, stuck: 1 };
    assert.deepEqual(sender.status("t").drop, expected);
    assert.equal(sender.status("t").reason, undefined);
    assert.equal(sender.status("t").oldest, 16953);
    const report = hop(sender, c);
    assert.equal(report.topic, "fms/v1/demo/dev/CR1-000017/evt");
    assert.equal(report.sq, 1);
    // Draft §4.3.5, encoded independently with fleetiq-platform@07acebad harness/mqtt/canrover.py.
    assert.equal(
      report.payload.toString("hex"),
      "aa616219019b6164a562746f1942386466726f6d1942386472656373016472696e67617465737475636b01616b6d71756575652e64726f70706564616d190352626d746365767462707682010062737101627471a163737263646e6f6e6563736576026373726363646576",
    );
    assert.equal(deliver(sender, c, ack(report, "quarantined")).length, 1);
    assert.equal(sender.status("e").oldest, 2);
    assert.deepEqual(sender.status("t").drop, expected);
    assert.equal(sender.send(), undefined);
    if (reconnect) {
      sender.disconnect(c);
      sender.advanceTo(125000);
      c = grant(sender);
    } else {
      sender.advanceTo(1019999);
      assert.equal(sender.send(), undefined);
      sender.advanceTo(1020000);
    }
    const retry = hop(sender, c);
    assert.equal(retry.sq, 2);
    assert.ok(retry.payload.includes("queue.dropped"));
    assert.deepEqual(deliver(sender, c, ack(report)), []);
    assert.deepEqual(sender.status("t").drop, expected);
    assert.equal(deliver(sender, c, ack(retry)).length, 1);
    assert.equal(sender.status("t").drop, undefined);
    assert.equal(sender.send(), undefined);
  }
});

test("explicit overflow at the 13 MB boundary removes only overwritten records and preserves E across reboot", () => {
  const store = memory();
  const sender = new CanRoverQueues({
    store,
    sha256,
    start: { ...start, t: 0 },
  });
  sender.captureUnencodable("t");
  const c = grant(sender);
  deliver(sender, c, ack(hop(sender, c)));
  const stuck = hop(sender, c);
  sender.advanceTo(120000);
  sender.capture(Array(116633).fill("tlm"));
  // The 25-byte stored record and 116633 T3 records leave 117 bytes.
  // T116634 needs 118. Normal capture still refuses to overwrite anything.
  assert.throws(() => sender.capture(["tlm"]), /spool-capacity/);
  assert.equal(sender.status("t").drop, undefined);
  const copies = sender.captureWithOverflow("tlm");
  assert.equal(copies[0]?.sq, 116634);
  assert.deepEqual(sender.status("t").drop, {
    from: 0,
    to: 0,
    recs: 1,
    stuck: 1,
  });
  const raw = Buffer.from(stored.digest_input_hex, "hex");
  raw.writeUInt32LE(0, 8);
  assert.deepEqual(deliver(sender, c, ack(stuck, "quarantined", raw)), []);
  assert.equal(sender.skipStuck("t", 0), false);
  assert.equal(sender.status("t").oldest, 1);
  assert.equal(sender.status("t").reason, undefined);
  assert.equal(hop(sender, c).sq, 1);
  sender.captureWithOverflow("tlm");
  sender.capture(["evt"]);
  const event = hop(sender, c);
  assert.equal(event.ring, "e");
  assert.ok(event.payload.includes("clock.step"));
  const fresh = new CanRoverQueues({ store, sha256, start: "reboot" });
  assert.equal(fresh.status("t").oldest, 2);
  assert.deepEqual(fresh.status("t").drop, {
    from: 0,
    to: 1,
    recs: 2,
    stuck: 1,
  });
  const next = grant(fresh);
  assert.deepEqual(hop(fresh, next).payload, event.payload);
  assert.equal(hop(fresh, next).b, 412);
  assert.equal(hop(fresh, next).ring, "t");
});

test("failed writes reserve permanent gaps, drain before reporting and retain losses newer than the frozen report", () => {
  const store = memory();
  const sender = new CanRoverQueues({ store, sha256, start });
  const c = grant(sender);
  deliver(sender, c, ack(hop(sender, c)));
  sender.failWrite("e");
  const e = hop(sender, c);
  // Same independent draft encoder as the USB case, omitting a zero stuck subset.
  assert.equal(
    e.payload.toString("hex"),
    "aa616219019b6164a462746f016466726f6d016472656373016472696e676165616b6d71756575652e64726f70706564616d190352626d746365767462707682010062737102627471a163737263646e6f6e6563736576026373726363646576",
  );
  assert.equal(deliver(sender, c, ack(e)).length, 1);
  sender.capture(Array(5).fill("tlm"));
  sender.failWrite("t");
  sender.capture(["diag"]);
  for (const sq of [16950, 16951, 16952, 16953, 16954, 16956]) {
    const next = hop(sender, c);
    assert.deepEqual([next.ring, next.sq], ["t", sq]);
  }
  const first = hop(sender, c);
  assert.ok(first.payload.includes("queue.dropped"));
  sender.failWrite("t");
  assert.equal(sender.send(), undefined);
  const open = { from: 16955, to: 16957, recs: 2, stuck: 0 };
  assert.deepEqual(sender.status("t").drop, open);
  const fresh = new CanRoverQueues({ store, sha256, start: "reboot" });
  assert.deepEqual(fresh.status("t").drop, open);
  assert.ok(!fresh.status("t").unsent.includes(16955));
  const next = grant(fresh);
  assert.equal(hop(fresh, next).sq, 0);
  assert.deepEqual(hop(fresh, next).payload, e.payload);
  assert.deepEqual(hop(fresh, next).payload, first.payload);
  assert.equal(deliver(fresh, next, ack(first)).length, 1);
  assert.deepEqual(fresh.status("t").drop, {
    from: 16957,
    to: 16957,
    recs: 1,
    stuck: 0,
  });
  assert.equal(hop(fresh, next).b, 412);
  for (let i = 0; i < 6; i++) assert.equal(hop(fresh, next).ring, "t");
  const last = hop(fresh, next);
  assert.ok(last.payload.includes("queue.dropped"));
  assert.equal(deliver(fresh, next, ack(last)).length, 1);
  assert.equal(fresh.status("t").drop, undefined);
});

test("an E reset retains the T range whose report was waiting on E", () => {
  const store = memory();
  const sender = new CanRoverQueues({ store, sha256, start });
  const c = grant(sender);
  deliver(sender, c, ack(hop(sender, c)));
  sender.failWrite("t");
  assert.ok(hop(sender, c).payload.includes("queue.dropped"));
  const fresh = new CanRoverQueues({
    store,
    sha256,
    start: "reboot",
    reset: "e",
  });
  assert.deepEqual(fresh.status("t").drop, {
    from: 16950,
    to: 16950,
    recs: 1,
    stuck: 0,
  });
  const next = grant(fresh);
  assert.ok(hop(fresh, next).payload.includes("device.boot"));
  assert.ok(hop(fresh, next).payload.includes("queue.reset"));
  const replay = hop(fresh, next);
  assert.ok(replay.payload.includes("queue.dropped"));
  assert.equal(deliver(fresh, next, ack(replay)).length, 1);
  assert.equal(fresh.status("t").drop, undefined);
});

test("reboot admits legacy queue recipes and rejects inconsistent loss evidence before writing", () => {
  const store = memory();
  store.write(
    '{"version":"canrover-queues-v1","b":411,"e":{"next":1,"rows":[[411,"boot"]]},"t":{"next":16951,"rows":[[411,"tlm"]]}}',
  );
  const reboot = () => new CanRoverQueues({ store, sha256, start: "reboot" });
  const sender = reboot();
  assert.equal(sender.status("t").oldest, 16950);
  sender.failWrite("t");
  const valid = JSON.parse(store.read() ?? "");
  for (const bad of [
    { ...valid, version: "canrover-queues-v1" },
    { ...valid, t: { ...valid.t, report: 0 } },
    { ...valid, t: { ...valid.t, drop: { ...valid.t.drop, stuck: 2 } } },
    { ...valid, t: { ...valid.t, drop: { ...valid.t.drop, recs: 2 } } },
    { ...valid, t: { ...valid.t, drop: { ...valid.t.drop, to: 16952 } } },
  ]) {
    store.write(JSON.stringify(bad));
    assert.throws(reboot, /spool-invalid/);
    assert.equal(store.read(), JSON.stringify(bad));
  }
});

test("the drain edge reserves the report sequence before new events, even with no free MQTT slot", () => {
  const sender = new CanRoverQueues({
    store: memory(),
    sha256,
    start,
    inflight: 1,
  });
  const c = grant(sender);
  deliver(sender, c, ack(hop(sender, c)));
  sender.capture(["tlm", "tlm"]);
  sender.failWrite("t");
  assert.deepEqual(sender.status("e").unsent, []);
  assert.equal(hop(sender, c).sq, 16950);
  const last = sender.send();
  assert.ok(last);
  assert.deepEqual(sender.status("e").unsent, [1]);
  sender.capture(["evt"]);
  assert.equal(sender.send(), undefined);
  sender.puback(c, last.packetId);
  const report = hop(sender, c);
  assert.ok(report.payload.includes("queue.dropped"));
  assert.equal(report.sq, 1);
  assert.ok(hop(sender, c).payload.includes("clock.step"));
});

test("quarantine alone qualifies E, then a late normal receipt cancels all retries and reboot forgets escalation", () => {
  const store = memory();
  const sender = new CanRoverQueues({ store, sha256, start });
  let now = 0;
  let boot: ReturnType<typeof hop> | undefined;
  for (const delay of [5000, 10000, 20000, 40000, 80000]) {
    const c = grant(sender);
    boot = hop(sender, c);
    assert.ok(boot.topic.endsWith("/evt"));
    sender.capture(["tlm"]);
    const progress = hop(sender, c);
    assert.equal(deliver(sender, c, ack(progress, "quarantined")).length, 1);
    now += 120000 + delay;
    sender.advanceTo(now);
  }
  assert.ok(boot);
  const c = grant(sender);
  assert.equal(hop(sender, c).topic, recover);
  sender.advanceTo(now + 120000);
  assert.equal(sender.status("e").reason, "queue.stuck");
  const copy = memory();
  copy.write(store.read() ?? "");
  const fresh = new CanRoverQueues({ store: copy, sha256, start: "reboot" });
  assert.deepEqual(hop(fresh, grant(fresh)).payload, boot.payload);
  assert.equal(deliver(sender, c, ack(boot)).length, 1);
  sender.advanceTo(now + 7200000);
  assert.equal(sender.send(), undefined);
  assert.equal(sender.status("e").reason, undefined);
  assert.equal(sender.status("e").drop, undefined);
});

test("a budget hold retains T backlog and live copies until the held original is sent or explicitly skipped", () => {
  const sender = new CanRoverQueues({ store: memory(), sha256, start });
  const c = grant(sender);
  deliver(sender, c, ack(hop(sender, c)));
  for (let i = 0; i < 11; i++) sender.captureUnencodable("t");
  sender.failWrite("t");
  for (let i = 0; i < 10; i++) assert.equal(hop(sender, c).topic, recover);
  assert.equal(sender.send(), undefined);
  assert.deepEqual(sender.status("t").unsent, [16960]);
  assert.equal(sender.status("t").backlog, true);
  assert.deepEqual(sender.status("e").unsent, []);
  const [copy] = sender.capture(["tlm"]);
  assert.equal(copy?.qos, 0);
  assert.equal(copy?.sq, 16962);
  assert.ok(hop(sender, c).topic.endsWith("/tlm/hist"));
  assert.deepEqual(sender.status("t").unsent, [16960]);
  assert.equal(sender.skipStuck("t", 16960), true);
  assert.equal(sender.status("t").backlog, false);
  assert.ok(hop(sender, c).payload.includes("queue.dropped"));
});

test("an incidental capture cannot erase a report behind an older E hole or let its replay settle newer losses", () => {
  for (const outcome of ["accepted", "quarantined"]) {
    const store = memory();
    const sender = new CanRoverQueues({ store, sha256, start });
    const c = grant(sender);
    hop(sender, c);
    sender.failWrite("t");
    const report = hop(sender, c);
    assert.equal(deliver(sender, c, ack(report, outcome)).length, 1);
    sender.capture(["evt"]);
    sender.failWrite("t");
    const fresh = new CanRoverQueues({
      store,
      sha256,
      start: "reboot",
      inflight: 6,
    });
    const next = grant(fresh);
    assert.equal(hop(fresh, next).sq, 0);
    const old = hop(fresh, next);
    assert.deepEqual(old.payload, report.payload);
    const before = fresh.status("t").drop;
    assert.equal(before?.recs, outcome === "accepted" ? 1 : 2);
    assert.equal(deliver(fresh, next, ack(old, outcome)).length, 1);
    assert.deepEqual(fresh.status("t").drop, before);
  }
});

test("reboot rejects double-counted gaps, intact loss endpoints and malformed historical reports", () => {
  const store = memory();
  const loss = { from: 0, to: 0, recs: 1, stuck: 1 };
  const report = { ring: "t", ...loss };
  const e = {
    next: 2,
    rows: [
      [411, "boot"],
      [411, report],
    ],
  };
  const t = { next: 1, rows: [[411, null]] };
  for (const bad of [
    { e, t: { ...t, report: 1, drop: loss } },
    { e, t: { ...t, rows: [[411, "diag"]], drop: loss } },
    { e, t: { ...t, rows: [[411, "diag"]], report: 1 } },
    {
      e: {
        ...e,
        rows: [
          [411, "boot"],
          [411, { ...report, stuck: 2 }],
        ],
      },
      t,
    },
    {
      e: {
        ...e,
        rows: [
          [411, "boot"],
          [411, { ...report, from: 1 }],
        ],
      },
      t,
    },
  ]) {
    const body = JSON.stringify({
      version: "canrover-queues-v2",
      b: 411,
      ...bad,
    });
    store.write(body);
    assert.throws(
      () => new CanRoverQueues({ store, sha256, start: "reboot" }),
      /spool-invalid/,
    );
    assert.equal(store.read(), body);
  }
});

test("quarantine of a replay from a reset T epoch never delays the first new loss report", () => {
  const store = memory();
  const sender = new CanRoverQueues({ store, sha256, start });
  const c = grant(sender);
  deliver(sender, c, ack(hop(sender, c)));
  sender.advanceTo(5000);
  sender.failWrite("t");
  const old = hop(sender, c);
  const fresh = new CanRoverQueues({
    store,
    sha256,
    start: "reboot",
    reset: "t",
  });
  const next = grant(fresh);
  assert.deepEqual(hop(fresh, next).payload, old.payload);
  assert.equal(deliver(fresh, next, ack(old, "quarantined")).length, 1);
  for (const kind of ["device.boot", "queue.reset"]) {
    const event = hop(fresh, next);
    assert.ok(event.payload.includes(kind));
    assert.equal(deliver(fresh, next, ack(event)).length, 1);
  }
  fresh.failWrite("t");
  const report = hop(fresh, next);
  assert.ok(report.payload.includes("queue.dropped"));
  assert.equal(report.b, 412);
  assert.deepEqual(fresh.status("t").drop, {
    from: 0,
    to: 0,
    recs: 1,
    stuck: 0,
  });
  assert.equal(deliver(fresh, next, ack(report)).length, 1);
  assert.equal(fresh.status("t").drop, undefined);
});

test("a new T backlog cannot postpone a quarantined report past 900 seconds or the next grant", () => {
  for (const trigger of ["timer", "grant", "reboot"]) {
    const store = memory();
    let sender = new CanRoverQueues({ store, sha256, start });
    let c = grant(sender);
    deliver(sender, c, ack(hop(sender, c)));
    sender.advanceTo(5000);
    sender.failWrite("t");
    const report = hop(sender, c);
    assert.equal(deliver(sender, c, ack(report, "quarantined")).length, 1);
    sender.captureUnencodable("t");
    sender.capture(Array(128).fill("tlm"));
    for (let i = 0; i < 128; i++) assert.equal(hop(sender, c).ring, "t");
    sender.advanceTo(904999);
    assert.equal(sender.send(), undefined);
    assert.deepEqual(sender.status("e").unsent, []);
    if (trigger === "timer") sender.advanceTo(905000);
    if (trigger === "grant") {
      sender.disconnect(c);
      sender.advanceTo(909999);
      c = grant(sender);
    }
    if (trigger === "reboot") {
      sender = new CanRoverQueues({ store, sha256, start: "reboot" });
      c = grant(sender);
      assert.ok(hop(sender, c).payload.includes("device.boot"));
    }
    assert.equal(sender.status("t").backlog, true);
    const retry = hop(sender, c);
    assert.equal(retry.ring, "e");
    assert.ok(retry.sq > report.sq);
    assert.ok(retry.payload.includes("queue.dropped"));
    assert.equal(deliver(sender, c, ack(retry)).length, 1);
    assert.equal(sender.status("t").drop, undefined);
  }
});

test("E reports cannot claim still-retained events or later positions, even on historical replay", () => {
  const store = memory();
  const report = { ring: "e", recs: 1, stuck: 0 };
  const laterBoot = JSON.stringify({
    version: "canrover-queues-v2",
    b: 412,
    e: {
      next: 3,
      rows: [
        [411, "boot"],
        [411, { ...report, ring: "t", from: 0, to: 0 }],
        [412, "boot"],
      ],
    },
    t: { next: 1, rows: [[412, null]], report: 1 },
  });
  store.write(laterBoot);
  assert.throws(
    () => new CanRoverQueues({ store, sha256, start: "reboot" }),
    /spool-invalid/,
  );
  assert.equal(store.read(), laterBoot);
  for (const [sq, linked] of [
    [2, true],
    [0, false],
  ] as const) {
    const body = JSON.stringify({
      version: "canrover-queues-v2",
      b: 411,
      e: {
        next: 3,
        rows: [
          [411, "boot"],
          [411, { ...report, from: sq, to: sq }],
          [411, null],
        ],
        ...(linked ? { report: 1 } : {}),
      },
      t: { next: 0, rows: [] },
    });
    store.write(body);
    assert.throws(
      () => new CanRoverQueues({ store, sha256, start: "reboot" }),
      /spool-invalid/,
    );
    assert.equal(store.read(), body);
  }
});

test("the last u32 loss cannot commit a count that would overflow on reporting or quarantine", () => {
  for (const active of [false, true]) {
    const store = memory();
    const loss = { from: 0, to: 0xfffffffe, recs: 0xffffffff, stuck: 0 };
    const e = active
      ? {
          next: 2,
          rows: [
            [411, "boot"],
            [411, { ring: "t", ...loss }],
          ],
        }
      : { next: 1, rows: [[411, "boot"]] };
    const t = {
      next: 0xffffffff,
      rows: [],
      ...(active ? { report: 1 } : { drop: loss }),
    };
    store.write(
      JSON.stringify({ version: "canrover-queues-v2", b: 411, e, t }),
    );
    const sender = new CanRoverQueues({ store, sha256, start: "reboot" });
    const before = store.read();
    assert.throws(() => sender.failWrite("t"), /spool-capacity/);
    assert.deepEqual(sender.status("t").drop, loss);
    assert.equal(store.read(), before);
    const fresh = new CanRoverQueues({ store, sha256, start: "reboot" });
    assert.deepEqual(fresh.status("t").drop, loss);
    grant(fresh);
  }
});
