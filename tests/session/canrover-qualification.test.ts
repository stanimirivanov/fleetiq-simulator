import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { test } from "node:test";
import {
  type QualificationCase,
  runQualification,
} from "../../src/session/canrover-qualification.ts";
import { CanRoverQueues } from "../../src/session/canrover-queues.ts";
import { ackTopic } from "../support/wire/canrover.ts";
import { inspectPublication, replyTo } from "../support/wire/qualification.ts";

function memory() {
  let body: string | undefined;
  return {
    read: () => body,
    write: (next: string) => {
      body = next;
    },
  };
}
const sha256 = (bytes: Buffer) => hash("sha256", bytes);
const start = { b: 412, e: 1129, t: 17101 };

test("a private qualification journal keeps new recipes separate and restores original evidence across clock changes", () => {
  const store = memory();
  const options = { store, sha256, qualification: true, inflight: 1 };
  const sender = new CanRoverQueues({ ...options, start });
  sender.capture(["anchor", "alm", "clear", "tlm"]);
  const c = sender.connect();
  assert.ok(c);
  sender.grant(c, ackTopic, 1);
  const [copy] = sender.capture(["battery"], 1798106410300);
  assert.ok(copy);
  assert.equal(copy.topic, "fms/v1/demo/dev/CR1-000017/tlm/live");
  assert.equal(copy.qos, 0);
  assert.throws(
    () => new CanRoverQueues({ store, sha256, start: "reboot" }),
    /spool-invalid/,
  );
  const reboot = new CanRoverQueues({ ...options, start: "reboot" });
  const next = reboot.connect();
  assert.ok(next);
  reboot.grant(next, ackTopic, 1);
  const sent = [];
  for (let i = 0; i < 7; i++) {
    const record = reboot.send(1798106440000);
    assert.ok(record);
    sent.push(inspectPublication(record.payload));
    reboot.puback(next, record.packetId);
  }
  assert.deepEqual(
    sent.map(({ fields: { b, mt, sq } }) => [b, mt, sq]),
    [
      [412, "evt", 1129],
      [412, "evt", 1130],
      [412, "alm", 1131],
      [412, "alm", 1132],
      [413, "evt", 1133],
      [412, "tlm", 17101],
      [412, "tlm", 17102],
    ],
  );
  assert.ok(sent[6]?.digest.equals(inspectPublication(copy.payload).digest));
  assert.equal(sent[6]?.fields.h, true);
  assert.equal(sent[6]?.fields.tp, 1798106440000);
  const legacy = memory();
  const original = new CanRoverQueues({ store: legacy, sha256, start });
  assert.throws(() => original.capture(["battery"]), /spool-invalid/);
  assert.throws(
    () => new CanRoverQueues({ ...options, store: legacy, start: "reboot" }),
    /spool-invalid/,
  );
});

async function trace(scenario: QualificationCase) {
  const rows: Array<Record<string, unknown>> = [];
  const result = await runQualification({
    scenario,
    store: memory(),
    sha256,
    signal: new AbortController().signal,
    exchange: async ({ will, frames }) => {
      const { fields } = inspectPublication(will);
      assert.equal(fields.ev, "lwt");
      for (const frame of frames) {
        const { fields } = inspectPublication(frame.payload);
        assert.equal(
          frame.retain,
          fields.mt === "status" || fields.mt === "meta",
        );
        rows.push({ ...fields, topic: frame.topic, qos: frame.qos });
        if (frame.confirm)
          assert.equal(frame.confirm(replyTo(frame.payload)), "accepted");
      }
      return true;
    },
  });
  assert.equal(result.status, "complete");
  return rows;
}

for (const scenario of ["live-first", "history-first"] as const) {
  test(
    scenario +
      " keeps the same original across both delivery orders with a single receipt",
    async () => {
      const rows = await trace(scenario);
      const prefix = "fms/v1/demo/dev/CR1-000017/";
      assert.deepEqual(
        rows.slice(0, 4).map((r) => r.ev ?? r.k ?? r.mt),
        ["meta", "birth", "device.boot", "clock.anchor"],
      );
      assert.deepEqual(rows[1]?.q, {
        pct: 0,
        e: [1129, 1131],
        t: [17101, 17102],
      });
      assert.deepEqual(rows[0]?.src, [
        {
          slot: "a1",
          kind: "battery",
          bus: 0,
          tag: "BAT-0451",
          list: {
            name: "example-battery",
            ver: 1,
            hash: "46834516",
            origin: "template",
            crc: "46834516",
          },
        },
      ]);
      const copies = rows.filter((r) => r.sq === 17102);
      for (const row of copies) {
        assert.equal(row.t0, 1798106400000);
        assert.equal(row.tp, 1798106410300);
        assert.deepEqual(row.pos, {
          t: 1798106409000,
          lat: 50.12345,
          lon: 10.23456,
          alt: 99,
          cog: 0,
          spd: 0,
          fix: 3,
          sat: 14,
          hdop: 0.9,
        });
      }
      const order = [
        [`${prefix}tlm/live`, 0, undefined],
        [`${prefix}tlm/hist`, 1, true],
      ];
      assert.deepEqual(
        copies.map((r) => [r.topic, r.qos, r.h]),
        scenario === "live-first" ? order : order.reverse(),
      );
      assert.deepEqual(rows.at(-1)?.q, {
        pct: 0,
        e: [1131, 1131],
        t: [17104, 17104],
      });
      assert.equal(rows.at(-1)?.ev, "shutdown");
    },
  );
}

test("the offline application can replay active and clear once despite the late degraded snapshot", async () => {
  const rows = await trace("offline-application");
  assert.deepEqual(
    rows.map((r) => r.ev ?? r.k ?? r.mt),
    [
      "meta",
      "birth",
      "device.boot",
      "tlm",
      "clock.anchor",
      "can.bus_off",
      "can.bus_off",
      "change",
      "change",
      "diag",
      "hb",
      "shutdown",
    ],
  );
  assert.deepEqual(
    rows.filter((r) => r.mt === "alm").map((r) => [r.sq, r.aid, r.st]),
    [
      [1131, 1131, "active"],
      [1132, 1131, "cleared"],
    ],
  );
  assert.deepEqual(
    rows.filter((r) => r.ev === "change").map((r) => [r.up, r.alm]),
    [
      [766, []],
      [762, [["can.bus_off", "dev", 1131, 0]]],
    ],
  );
  assert.deepEqual(rows.at(-2)?.q, {
    pct: 0,
    e: [1133, 1133],
    t: [17193, 17193],
  });
  assert.equal(rows[3]?.m0, 18500);
  assert.equal(rows[4]?.t, 1798105687600);
  assert.equal(rows[9]?.sq, 17192);
});

test("the 59,999 ms reboot replays only T, then reports a failed write and resets T under a higher boot", async () => {
  const rows = await trace("journal-replay");
  assert.deepEqual(
    rows.filter((r) => r.b === 412 && r.ev).map((r) => r.up),
    [0, 1, 60],
  );
  assert.deepEqual(
    rows.filter((r) => r.sq !== undefined).map((r) => [r.b, r.sq, r.k ?? r.mt]),
    [
      [411, 1128, "device.boot"],
      [411, 16950, "tlm"],
      [412, 1129, "device.boot"],
      [411, 16950, "tlm"],
      [412, 1130, "queue.dropped"],
      [413, 1131, "device.boot"],
      [413, 1132, "queue.reset"],
      [413, 0, "tlm"],
    ],
  );
  assert.deepEqual(
    rows.filter((r) => r.sq === 16950)[0],
    rows.filter((r) => r.sq === 16950)[1],
  );
  assert.deepEqual(rows.find((r) => r.ev === "change")?.q, {
    pct: 0,
    e: [1130, 1131],
    t: [16952, 16952, 16951, 16951],
  });
  assert.deepEqual(rows.find((r) => r.k === "queue.dropped")?.d, {
    from: 16951,
    to: 16951,
    recs: 1,
    ring: "t",
  });
  assert.deepEqual(rows.at(-1)?.q, { pct: 0, e: [1133, 1133], t: [1, 1] });
});

test("an interrupted exchange cannot report completion or provision another boot", async () => {
  const store = memory();
  let attempts = 0;
  const result = await runQualification({
    scenario: "journal-replay",
    store,
    sha256,
    signal: new AbortController().signal,
    exchange: async ({ frames }) => {
      attempts++;
      frames.next();
      return true;
    },
  });
  assert.equal(result.status, "incomplete");
  assert.equal(attempts, 1);
});

test("publication UTC milliseconds are admitted only for qualification before any queue effect", () => {
  for (const qualification of [false, true]) {
    const store = memory();
    const sender = new CanRoverQueues({ store, sha256, start, qualification });
    const before = store.read();
    for (const tp of qualification
      ? [-1, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1]
      : [1798106410300]) {
      assert.throws(() => sender.capture(["tlm"], tp), /spool-invalid/);
      assert.throws(() => sender.send(tp), /spool-invalid/);
      assert.equal(store.read(), before);
    }
  }
});
