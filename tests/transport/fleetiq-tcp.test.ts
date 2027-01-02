import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import type { Socket } from "node:net";
import { test } from "node:test";
import { runFleetIq } from "../../src/transport/fleetiq-tcp.ts";
import { reader, withPeer } from "../support/peers/peer.ts";
import {
  delivery,
  fixtureFrame,
  reset,
  vector,
} from "../support/wire/fleetiq-tcp.ts";

function options(port: number) {
  return {
    host: "127.0.0.1",
    port,
    deviceId: vector("hello").subarray(14, -5).toString("ascii"),
    digest: (bytes: Buffer) => createHash("sha256").update(bytes).digest(),
  };
}

const receipt = (name: string) => vector(name, delivery, "receipt_hex");

test("rc.3 fragmented partial receipts and coalesced controls release only exact copies", {
  timeout: 5000,
}, async () => {
  const batch = vector("batch", delivery);
  await withPeer(
    async (socket) => {
      const read = reader(socket);
      assert.deepEqual(await read(vector("hello").length), vector("hello"));
      socket.write(vector("welcome"));
      assert.deepEqual(await read(batch.length), batch);
      const fragment = receipt("t801");
      socket.write(Buffer.concat([vector("ping"), fragment.subarray(0, 7)]));
      assert.deepEqual(await read(vector("pong").length), vector("pong"));
      socket.write(
        Buffer.concat([fragment.subarray(7), fragment, receipt("t800")]),
      );
      await once(socket, "close");
    },
    async (port) => {
      const result = await runFleetIq(options(port), batch);
      assert.deepEqual(result.outcomes, [0, 0]);
      assert.equal(result.status, "complete");
    },
  );
});

async function authorize(socket: Socket, packet?: Buffer) {
  const read = reader(socket);
  assert.deepEqual(await read(vector("hello").length), vector("hello"));
  socket.write(vector("welcome"));
  if (packet) assert.deepEqual(await read(packet.length), packet);
  return read;
}

function clock(start: number) {
  let time = start;
  let alarm: { at: number; wake: () => void } | undefined;
  return {
    now: () => time,
    at(at: number, wake: () => void) {
      assert.equal(alarm, undefined);
      alarm = { at, wake };
      return () => {
        alarm = undefined;
      };
    },
    set(ms: number) {
      time = ms;
    },
    fire(ms: number) {
      assert.equal(alarm?.at, ms);
      time = ms;
      alarm?.wake();
    },
    deadline: () => alarm?.at,
  };
}

test("R11 keeps the send deadline after partial progress, PONG and duplicates", {
  timeout: 5000,
}, async () => {
  const timer = clock(10000);
  const batch = vector("batch", delivery);
  await withPeer(
    async (socket) => {
      const read = await authorize(socket, batch);
      timer.set(19000);
      socket.write(Buffer.concat([receipt("t800"), vector("ping")]));
      await read(vector("pong").length);
      timer.set(35000);
      socket.write(
        Buffer.concat([receipt("t800"), vector("pong"), vector("ping")]),
      );
      await read(vector("pong").length);
      timer.set(40000);
      socket.write(receipt("t801"));
    },
    async (port) => {
      const result = await runFleetIq(
        { ...options(port), clock: timer, failures: 5 },
        batch,
      );
      assert.deepEqual(result, {
        status: "ack-timeout",
        outcomes: [0, null],
        failures: 1,
        attempts: 1,
      });
      assert.equal(timer.deadline(), undefined);
    },
  );
});

test("lost receipt retries only the frozen remainder on a fresh socket after capped backoff", {
  timeout: 5000,
}, async () => {
  const batch = vector("batch", delivery);
  const timer = clock(0);
  const waiting = Promise.withResolvers<number>();
  const source = Buffer.from(batch);
  await withPeer(
    async (socket, attempt) => {
      if (attempt === 1) {
        const read = await authorize(socket, batch);
        source.fill(0);
        socket.write(Buffer.concat([receipt("t800"), vector("ping")]));
        await read(vector("pong").length);
        socket.destroy();
        assert.equal(await waiting.promise, 1);
        timer.fire(900000);
      } else {
        await authorize(socket, vector("t801", delivery));
        socket.end(receipt("t801"));
      }
    },
    async (port) => {
      const result = await runFleetIq(
        {
          ...options(port),
          clock: timer,
          failures: 5,
          maxAttempts: 2,
          retryMs: (failures: number) => {
            waiting.resolve(failures);
            return 1200000;
          },
        },
        source,
      );
      assert.deepEqual(result, {
        status: "complete",
        outcomes: [0, 0],
        attempts: 2,
        failures: 0,
      });
    },
  );
});

test("R11 idle activity moves only the probe, which requires a matching token", {
  timeout: 5000,
}, async () => {
  const timer = clock(0);
  await withPeer(
    async (socket) => {
      const read = await authorize(socket);
      timer.set(20000);
      socket.write(vector("ping"));
      assert.deepEqual(await read(vector("pong").length), vector("pong"));
      timer.fire(140000);
      assert.deepEqual(
        await read(vector("ping").length),
        fixtureFrame(3, [Buffer.alloc(4)]),
      );
      socket.write(
        Buffer.concat([fixtureFrame(4, [Buffer.alloc(4, 1)]), vector("ping")]),
      );
      assert.deepEqual(await read(vector("pong").length), vector("pong"));
      socket.end(fixtureFrame(4, [Buffer.alloc(4)]));
    },
    async (port) => {
      const result = await runFleetIq({
        ...options(port),
        clock: timer,
        failures: 5,
      });
      assert.deepEqual(result, {
        status: "complete",
        outcomes: [],
        attempts: 1,
        failures: 5,
      });
    },
  );
});

test("invalid whole receipt closes before its valid first entry can release a record", {
  timeout: 5000,
}, async () => {
  const batch = vector("batch", delivery);
  const valid = receipt("t800").subarray(14, -5);
  const invalid = receipt("t801").subarray(14, -5);
  invalid[9] = 2;
  for (const last of [invalid, valid]) {
    await withPeer(
      async (socket) => {
        await authorize(socket, batch);
        socket.write(fixtureFrame(0x20, [valid, last]));
        await once(socket, "close");
      },
      async (port) => {
        const result = await runFleetIq(
          { ...options(port), failures: 5 },
          batch,
        );
        assert.deepEqual(result, {
          status: "unexpected-reply",
          outcomes: [null, null],
          attempts: 1,
          failures: 6,
        });
      },
    );
  }
});

test("wrong digest, reset confirmation and a pre-send receipt leave backoff intact", {
  timeout: 5000,
}, async () => {
  const batch = vector("t800", delivery);
  await withPeer(
    async (socket) => {
      const read = reader(socket);
      await read(vector("hello").length);
      socket.write(Buffer.concat([vector("welcome"), receipt("t800")]));
      assert.deepEqual(await read(batch.length), batch);
      socket.end(
        Buffer.concat([
          receipt("changed_same_id"),
          vector("event_reset_ack", reset),
          receipt("t801"),
        ]),
      );
    },
    async (port) => {
      const result = await runFleetIq({ ...options(port), failures: 5 }, batch);
      assert.deepEqual(result, {
        status: "connection-closed",
        outcomes: [null],
        attempts: 1,
        failures: 6,
      });
    },
  );
});

test("QUARANTINED and EVENT receipts both reset failures without changing the outcome", {
  timeout: 5000,
}, async () => {
  for (const [request, reply, expected] of [
    [vector("identity_only", delivery), receipt("identity_only"), 1],
    [vector("event"), vector("event_receipt"), 0],
  ] as const) {
    await withPeer(
      async (socket) => {
        await authorize(socket, request);
        socket.end(reply);
      },
      async (port) => {
        const result = await runFleetIq(
          { ...options(port), failures: 5 },
          request,
        );
        assert.deepEqual(result, {
          status: "complete",
          outcomes: [expected],
          attempts: 1,
          failures: 0,
        });
      },
    );
  }
});

test("only an accepting WELCOME permits a data packet", {
  timeout: 5000,
}, async () => {
  for (const name of ["refused", "ping", "event_receipt", "wrong_crc"]) {
    await withPeer(
      async (socket) => {
        const read = reader(socket);
        await read(vector("hello").length);
        socket.write(vector(name));
        await assert.rejects(
          read(1),
          /unexpected-client-close|Premature close/,
        );
      },
      async (port) => {
        const result = await runFleetIq(options(port), vector("event"));
        assert.equal(
          result.status,
          name === "refused" ? "login-refused" : "unexpected-reply",
        );
        assert.deepEqual(result.outcomes, [null]);
      },
    );
  }
});

test("R11 fragmented packet assembly expires from its first byte", {
  timeout: 5000,
}, async () => {
  const timer = clock(2000);
  const armed = Promise.withResolvers<void>();
  const rearmed = Promise.withResolvers<void>();
  const watched = {
    ...timer,
    at(at: number, wake: () => void) {
      if (at === 32000) (timer.now() === 2000 ? armed : rearmed).resolve();
      return timer.at(at, wake);
    },
  };
  const batch = vector("batch", delivery);
  await withPeer(
    async (socket) => {
      await authorize(socket, batch);
      socket.write(receipt("t800").subarray(0, 1));
      await armed.promise;
      timer.set(31000);
      socket.write(receipt("t800").subarray(1, 8));
      await rearmed.promise;
      timer.fire(32000);
    },
    async (port) => {
      const result = await runFleetIq(
        { ...options(port), clock: watched, receiptMs: 60000 },
        batch,
      );
      assert.equal(result.status, "assembly-timeout");
      assert.deepEqual(result.outcomes, [null, null]);
    },
  );
});

test("denied destinations and invalid requests fail before socket acquisition", async () => {
  const config = options(1);
  for (const invalid of [
    { host: "203.0.113.1" },
    { host: "localhost" },
    { port: 0 },
    { deviceId: "bad" },
    { maxAttempts: 101 },
    { receiptMs: 0 },
    { failures: -1 },
    { digest: () => Buffer.alloc(1) },
  ]) {
    await assert.rejects(
      runFleetIq({ ...config, ...invalid }, vector("event")),
      { message: "invalid-session" },
    );
  }
  for (const invalid of [
    vector("ping"),
    vector("truncated"),
    vector("coalesced"),
  ]) {
    await assert.rejects(runFleetIq(config, invalid), {
      message: "invalid-session",
    });
  }
});

test("cancellation retires the socket and disarms the pending receipt", {
  timeout: 5000,
}, async () => {
  const abort = new AbortController();
  const timer = clock(0);
  await withPeer(
    async (socket) => {
      await authorize(socket, vector("event"));
      abort.abort();
      await once(socket, "close");
    },
    async (port) => {
      const config = { ...options(port), signal: abort.signal, clock: timer };
      const result = await runFleetIq(config, vector("event"));
      assert.equal(result.status, "cancelled");
      assert.deepEqual(result.outcomes, [null]);
      assert.equal(timer.deadline(), undefined);
      assert.equal((await runFleetIq(config, vector("event"))).attempts, 0);
    },
  );
});

test("a retired receipt cannot release an unchanged retry or reset the failure count", {
  timeout: 5000,
}, async () => {
  const batch = vector("t800", delivery);
  const timer = clock(0);
  const wait = Promise.withResolvers<void>();
  await withPeer(
    async (socket, attempt) => {
      const read = await authorize(socket, batch);
      if (attempt === 1) {
        timer.fire(30000);
        await wait.promise;
        assert.equal(timer.deadline(), 31000);
        socket.write(receipt("t800"));
        timer.fire(31000);
      } else {
        socket.write(vector("ping"));
        assert.deepEqual(await read(vector("pong").length), vector("pong"));
        socket.end();
      }
    },
    async (port) => {
      const result = await runFleetIq(
        {
          ...options(port),
          clock: timer,
          maxAttempts: 2,
          retryMs: () => {
            wait.resolve();
            return 1000;
          },
        },
        batch,
      );
      assert.deepEqual(result, {
        status: "connection-closed",
        attempts: 2,
        failures: 2,
        outcomes: [null],
      });
    },
  );
});

test("one device cannot overlap EVENT and TELEMETRY across calls", {
  timeout: 5000,
}, async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  await withPeer(
    async (socket) => {
      await authorize(socket, vector("event"));
      started.resolve();
    },
    async (port) => {
      const active = runFleetIq(
        { ...options(port), signal: controller.signal },
        vector("event"),
      );
      await started.promise;
      try {
        await assert.rejects(
          runFleetIq({ ...options(port), receiptMs: 100 }, vector("two_buses")),
          { message: "invalid-session" },
        );
      } finally {
        controller.abort();
        await active;
      }
    },
  );
});

test("periodic control traffic cannot keep the bench open beyond its total budget", {
  timeout: 5000,
}, async () => {
  const timer = clock(0);
  await withPeer(
    async (socket) => {
      const read = await authorize(socket);
      socket.write(vector("ping"));
      await read(vector("pong").length);
      timer.set(90000);
      socket.write(vector("ping"));
      await read(vector("pong").length);
      timer.fire(100000);
    },
    async (port) => {
      const result = await runFleetIq({
        ...options(port),
        clock: timer,
        totalMs: 100000,
      });
      assert.equal(result.status, "run-timeout");
    },
  );
});

test("an unmatched entry does not hide a matching neighbor or release a pending record", {
  timeout: 5000,
}, async () => {
  const batch = vector("batch", delivery);
  await withPeer(
    async (socket) => {
      await authorize(socket, batch);
      socket.end(
        fixtureFrame(0x20, [
          receipt("changed_same_id").subarray(14, -5),
          receipt("t801").subarray(14, -5),
        ]),
      );
    },
    async (port) => {
      const result = await runFleetIq({ ...options(port), failures: 5 }, batch);
      assert.deepEqual(result, {
        status: "connection-closed",
        attempts: 1,
        failures: 1,
        outcomes: [null, 0],
      });
    },
  );
});

test("handshake expiry and cancellation during backoff close without sending data", {
  timeout: 5000,
}, async () => {
  const timer = clock(0);
  const cancel = new AbortController();
  const retry = Promise.withResolvers<number>();
  await withPeer(
    async (socket) => {
      const read = reader(socket);
      assert.deepEqual(await read(vector("hello").length), vector("hello"));
      timer.fire(30000);
      assert.equal(await retry.promise, 1);
      cancel.abort();
    },
    async (port) => {
      const result = await runFleetIq(
        {
          ...options(port),
          clock: timer,
          signal: cancel.signal,
          maxAttempts: 2,
          retryMs: (failures) => {
            retry.resolve(failures);
            return 5000;
          },
        },
        vector("event"),
      );
      assert.deepEqual(result, {
        status: "cancelled",
        attempts: 1,
        failures: 1,
        outcomes: [null],
      });
      assert.equal(timer.deadline(), undefined);
    },
  );
});
