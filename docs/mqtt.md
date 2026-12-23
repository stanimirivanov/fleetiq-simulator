# Synthetic MQTT gateway drill

The simulator implements the gateway side of the [provisional v1 profile](https://github.com/stanimirivanov/fleetiq-platform/blob/63b85b51d94881951a81342fe08fc624e19c6890/contracts/mqtt/v1/README.md).
The [unchanged upstream examples](../contracts/mqtt/v1/examples.json.fixture)
have SHA-256 `547af6474d11003a0ebf73a1cf491cf7715a9b4b456d38f53a38576f37127fb4`.
This mode makes no claim about installed ingestion, decoded output, hardware or
firmware. TCP and UDP commands keep their own configuration and delivery rules.

## Commission one disposable test route

Use an isolated, explicitly authorized broker on IPv4 loopback with a certificate
valid for `localhost`. Require distinct client certificates and deny anonymous
access, principal takeover, Wills, retained traffic, aliases, bridges, shared
filters and wildcard access. Bind the synthetic principal `publisher-a` to
client ID `gateway-a`, identifier `gw01` and the exact example A route. Grant
the gateway write access only to `fiq/v1/t/ta/c/ca/d/da/g/g1/up` and read access
only to `fiq/v1/t/ta/c/ca/d/da/g/g1/receipt`. Grant the independent responder
the inverse permissions. Establish its subscription before publishing.
The broker authenticates the responder. A compromised broker could forge receipts.

Enforce the profile limits at the broker, including one in-flight QoS 1 transfer
per direction, 1,024-byte packets, 10 publications and 10 KiB per second per
direction per principal and test tenant. Keep one gateway and one spool per
binding. Stop if the mapping, trust or limits cannot be enforced.

Use an owned 0700 directory outside the checkout. Create a single-link 0600
UTF-8 JSON file there (16 KiB maximum). Replace the PEM placeholders with
JSON-escaped strings. Provision a unique eight-byte epoch as 16 lowercase hex
digits across all channels for this device. The example epoch is reserved for
isolated vector tests with fresh broker and responder state.

```json
{
  "action": "init",
  "epoch": "0001020304050607",
  "version": "5.0",
  "port": 8883,
  "ca": "<test broker CA PEM>",
  "cert": "<gateway certificate PEM>",
  "key": "<gateway private key PEM>"
}
```

Build with `pnpm build`. Run the following command after each configuration
change, substituting the private path and separately approving the exact port.

```sh
node dist/cli.js mqtt --config "$private/config.json" --allow-test-target 127.0.0.1:8883
```

1. Run `init` once. It creates the sibling `private-mqtt` checkpoint and writer
   lock without connecting. The version may also be `3.1.1`.
2. Change `action` to `publish` and add a signed 32-bit integer `count`. Each
   invocation reserves one new event. For the example epoch, two successful
   submissions of `-7` produce A then C. The first counter is `08090a0b0c0d0e0f`.
3. After interruption change `action` to `resume` and remove `count`. Keep the
   original target, trust material, version and epoch. The simulator refuses
   replacement of pending work. A successful resume consumes only that head.

## Interpret results and recover

Each attempt starts clean, subscribes at QoS 1, then sends one non-retained
26-byte frame at QoS 1. Each retry uses a fresh packet identifier derived
from the durable attempt number and leaves DUP clear. The ten-second exchange deadline includes TLS setup.
The first attempt waits 100 ms. Retries wait half to all of 1, 2, 4, 8 and
16 seconds with jitter, including after a restart. Writes reserve the event
and attempt before transmission. Only a live, non-retained QoS 1 receipt with
the exact topic, generation, success bytes, event key and full-frame SHA-256
can clear the head. It can arrive before PUBACK.

The JSON result reports `status`, durable `attempts` and last exchange `puback`
(`none`, `accepted`, `unmatched` or `rejected`). Initialization and completion
exit 0. Cancellation exits 130. Six unsuccessful attempts park the head and
exit 3. Resume cannot reset the limit. Input errors exit 2 and storage failures
exit 4. Keep credentials, checkpoints and captures private.

Stop on exhaustion, failed durable writes, counter wrap, rollback, cloning,
credential changes or lost history. Quarantine the old directory for authorized
reconciliation. Never delete or edit the checkpoint to retry. The SQLite
witness detects copied inodes and a stale or missing JSON checkpoint. External
provisioning must prevent reuse of epochs, including after total loss or a
coordinated in-place rollback of both files. Fence the old producer before
commissioning a fresh unique epoch. Never reroute pending work.

## Reproduce the fault scenarios

With the pinned Node runtime and OpenSSL CLI available, run

```sh
node --test tests/{wire,session,storage,transport,cli}/mqtt.test.ts
```

The independent loopback broker uses temporary certificates and checks client
packets against literal protocol bytes for both versions. It disconnects,
drops receipts, substitutes wrong topics, keys and digests, and exercises early
receipts and denied acknowledgements. Its stateful responder accepts A,
withholds a receipt for divergent B under the same key, then confirms exact A
again. Only the test peer and fixtures inject conflicts. CLI tests kill the
publisher before PUBACK and after the gateway saves broker acceptance during
retry backoff. Both protocol versions verify exact replay, fresh packet IDs
and advancing attempt counts. The cancellation drill reserves a head without
network traffic, then retries a broker-only acknowledgement to completion.
