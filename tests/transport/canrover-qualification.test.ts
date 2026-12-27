import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { test } from "node:test";
import { TLSSocket } from "node:tls";
import { runQualification } from "../../src/session/canrover-qualification.ts";
import { exchangeQualification } from "../../src/transport/mqtt.ts";
import { qualificationBroker } from "../support/peers/qualification.ts";

for (const version of ["3.1.1", "5.0"] as const) {
  test(version +
    " delivers the battery schedule with a retained Will, fresh grant and independent custody", {
    timeout: 8000,
  }, async (t) => {
    const peer = await qualificationBroker(version);
    t.after(peer.close);
    let body: string | undefined;
    const result = await runQualification({
      scenario: "live-first",
      store: {
        read: () => body,
        write: (next) => {
          body = next;
        },
      },
      sha256: (bytes) => hash("sha256", bytes),
      signal: AbortSignal.timeout(5000),
      exchange: (attempt) => exchangeQualification(peer.target, attempt),
    });
    assert.deepEqual(result, { status: "complete", accepted: 5 });
    assert.deepEqual(peer.timeline, [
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
    ]);
  });
}

for (const fault of [
  "downgrade",
  "withhold",
  "retained",
  "wrong-digest",
  "quarantine",
  "silent",
  "reject",
  "no-retain",
] as const) {
  test(`qualification stops without advancing the schedule on ${fault}`, {
    timeout: 6000,
  }, async (t) => {
    const peer = await qualificationBroker("5.0", fault);
    t.after(peer.close);
    let body: string | undefined;
    const signal = AbortSignal.timeout(fault === "silent" ? 300 : 3000);
    const result = await runQualification({
      scenario: "journal-replay",
      store: {
        read: () => body,
        write: (next) => {
          body = next;
        },
      },
      sha256: (bytes) => hash("sha256", bytes),
      signal,
      exchange: (attempt) => exchangeQualification(peer.target, attempt),
    });
    assert.equal(
      result.status,
      fault === "silent"
        ? "cancelled"
        : fault === "quarantine"
          ? "quarantined"
          : "incomplete",
    );
    assert.equal(result.accepted, 0);
    assert.deepEqual(
      peer.timeline,
      ["downgrade", "silent", "no-retain"].includes(fault)
        ? ["will/411"]
        : ["will/411", "meta", "birth", "evt/411/1128/1"],
    );
    assert.ok(body);
    assert.deepEqual(JSON.parse(body).e.rows, [[411, "boot"]]);
    assert.deepEqual(JSON.parse(body).t.rows, [[411, "tlm"]]);
  });
}

test("the qualification adapter confines publications to the synthetic device grants", {
  timeout: 5000,
}, async (t) => {
  const peer = await qualificationBroker("5.0");
  t.after(peer.close);
  const result = await runQualification({
    scenario: "live-first",
    store: { read: () => undefined, write: () => {} },
    sha256: (bytes) => hash("sha256", bytes),
    signal: AbortSignal.timeout(3000),
    exchange: (attempt) =>
      exchangeQualification(peer.target, {
        ...attempt,
        frames: (function* () {
          for (const frame of attempt.frames)
            yield { ...frame, topic: "outside" };
        })(),
      }),
  });
  assert.equal(result.status, "incomplete");
  assert.deepEqual(peer.timeline, ["will/412"]);
});

test("an early quarantine leaves the independent publisher PUBACK wait cancellable", {
  timeout: 5000,
}, async (t) => {
  const peer = await qualificationBroker("5.0", "held-puback");
  t.after(peer.close);
  const result = await runQualification({
    scenario: "live-first",
    store: { read: () => undefined, write: () => {} },
    sha256: (bytes) => hash("sha256", bytes),
    signal: AbortSignal.timeout(600),
    exchange: (attempt) => exchangeQualification(peer.target, attempt),
  });
  assert.equal(result.status, "cancelled");
  assert.equal(peer.counts().receiptAcks, 1);
  assert.deepEqual(peer.timeline, [
    "will/412",
    "meta",
    "birth",
    "evt/412/1129/1",
  ]);
});

for (const fault of ["trailing", "write-failure"] as const) {
  test(`final DISCONNECT rejects ${fault} before completing qualification`, {
    timeout: 5000,
  }, async (t) => {
    const peer = await qualificationBroker(
      "5.0",
      fault === "trailing" ? fault : undefined,
    );
    t.after(peer.close);
    if (fault === "write-failure") {
      const end = TLSSocket.prototype.end;

      // A failing Writable calls its end callback with an error before close.
      t.mock.method(
        TLSSocket.prototype,
        "end",
        function (this: TLSSocket, ...args: unknown[]) {
          const [bytes, callback] = args;
          if (Buffer.isBuffer(bytes) && bytes.equals(Buffer.of(0xe0, 0))) {
            if (typeof callback === "function")
              callback(new Error("synthetic write failure"));
            this.destroy();
            return this;
          }
          return Reflect.apply(end, this, args);
        },
      );
    }
    const result = await runQualification({
      scenario: "live-first",
      store: { read: () => undefined, write: () => {} },
      sha256: (bytes) => hash("sha256", bytes),
      signal: AbortSignal.timeout(3000),
      exchange: (attempt) => exchangeQualification(peer.target, attempt),
    });
    assert.deepEqual(result, { status: "incomplete", accepted: 5 });
    assert.equal(peer.counts().disconnects, 0);
  });
}

test("session defects propagate after closing TLS instead of reporting a peer failure", {
  timeout: 5000,
}, async (t) => {
  const peer = await qualificationBroker("5.0");
  t.after(peer.close);
  const defect = new TypeError("synthetic session defect");
  await assert.rejects(
    runQualification({
      scenario: "live-first",
      store: { read: () => undefined, write: () => {} },
      sha256: () => {
        throw defect;
      },
      signal: AbortSignal.timeout(3000),
      exchange: (attempt) => exchangeQualification(peer.target, attempt),
    }),
    (e) => e === defect,
  );
});
