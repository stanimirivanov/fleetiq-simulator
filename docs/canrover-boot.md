# One CANRover boot on a private broker

Use `canrover-boot` for the isolated [platform #756](https://github.com/stanimirivanov/fleetiq-platform/issues/756)
lost-receipt drill. Each invocation attempts at most one clean connection
and one non-retained QoS 1 publication. A receipt can transfer custody
before the publisher gets a PUBACK. A PUBACK alone leaves the event pending.

## Commission the synthetic route

Use a fresh disposable environment for each MQTT version. The broker must
listen on an explicitly approved IPv4 loopback port, present a certificate
valid for `localhost` and require mutual TLS with distinct ephemeral test
principals. Bind the publisher certificate to client ID `CR1-000017`. Permit
only the following routes at QoS 1.

| Topic | Publisher | Subscriber |
|---|---|---|
| `fms/v1/demo/dev/CR1-000017/evt` | Simulator | Controlled responder or platform normaliser |
| `fms/v1/demo/dev/CR1-000017/ack` | Same responder or normaliser | Simulator |

Establish the responder's subscription first. Deny anonymous access, takeover,
other writers, wildcard filters, bridges, aliases and retained traffic on
both topics. Enforce retention at the broker even for live forwarding.
MQTT 3.1.1 can clear the original retain flag. MQTT 5 uses Retain As Published.
The broker authenticates the writer. Anyone able to forge receipts could
release pending work. Use property-free deliveries and SUBACKs, bounded
rates, one in-flight QoS 1 packet per direction and a 1,024-byte packet cap.

## Publish and resume

Use the repository's pinned tools and run `pnpm build`. Outside the checkout,
create an owned 0700 directory and single-link 0600 UTF-8 `config.json`
(up to 16 KiB). Supply the test PEM strings with JSON escaping. Select
`3.1.1` or `5.0` and substitute the commissioned port in both places.

```json
{
  "action": "publish",
  "version": "5.0",
  "port": 8883,
  "ca": "<test broker CA PEM>",
  "cert": "<test device certificate PEM>",
  "key": "<test device private key PEM>"
}
```

```sh
node dist/cli.js canrover-boot --config "$private/config.json" --allow-test-target 127.0.0.1:8883
```

1. Run once with `publish`. The locked sibling `private-canrover` checkpoint
   saves the original E ring, boot 412, sequence 1129, digest and exact
   115-byte CBOR record before connecting. Existing state blocks replacement.
2. Withhold the application receipt while permitting broker PUBACK. Stop
   the connection or let the attempt expire. Restart both ends. Change only
   `action` to `resume` and run the same command. Check for the same E1 bytes,
   one stored platform event and one queued work item in the platform drill.
3. Return a live matching receipt. A further `resume` reports the saved
   disposition with `puback` set to `none` and opens no connection.

Each connection requires the exact fresh QoS 1 subscription grant before
publishing. Allow 30 seconds for connection and subscription, then 30 seconds
for publisher PUBACK and 120 seconds from publication for a receipt. A
disconnect or timeout ends the attempt. The caller controls restart and
backoff. No in-connection retries occur.

The JSON output separates this attempt's `puback` (`none`, `accepted`,
`unmatched` or `rejected`) from `status`.

| Status | Exit | Next step |
|---|---|---|
| `pending` | 3 | Retain and resume the original event |
| `accepted` | 0 | Custody transferred. Check downstream effects separately |
| `quarantined` | 3 | Custody transferred. Investigate without claiming ingestion |
| `cancelled` | 130 | Inspect progress with `resume` |

Input errors exit 2 and storage failures exit 4. Stop on lost, cloned,
rolled back or uncertain state. Fence the publisher and preserve the
directory for reconciliation. Never edit, reroute or initialize over a
checkpoint. For rollback stop invoking this mode and retain its private
directory. The [provisional gateway](mqtt.md), TCP and UDP remain independent.

## Reproduce the simulator evidence

[Platform contract](https://github.com/stanimirivanov/fleetiq-platform/blob/07acebad0a4275822950b55b9e480bf4732987f5/contracts/mqtt/canrover/v1/README.md)
at `07acebad0a4275822950b55b9e480bf4732987f5` supplies the two unchanged
synthetic examples below. Follow [VERIFY.md](https://github.com/stanimirivanov/fleetiq-platform/blob/07acebad0a4275822950b55b9e480bf4732987f5/contracts/mqtt/canrover/v1/VERIFY.md)
at that commit. Run `python3 -B harness/mqtt/canrover.py` there and expect
11 passing comparisons and controls.

| Fixture | SHA-256 |
|---|---|
| [Publications and receipts](../contracts/mqtt/canrover/v1/canrover-receipt-v1-vectors.json.fixture) | `42e8eb66623b4d65c258371a09e95767adf875b35a938085dd14c299fa70bdcd` |
| [Stored recovery reference](../contracts/mqtt/canrover/v1/canrover-stored-recovery-v1-vector.json.fixture) | `3d48bd351b078dc50728ce25bcd9a4ffa9cf65475d34301d36844a9e92d502a6` |

From the simulator root with Node and OpenSSL available, run

```sh
node --test tests/{wire,session,transport,cli}/canrover.test.ts
```

The independent TLS peer checks both versions against `E1-boot`. It
withholds receipts through process death, sends wrong, stale, oversized,
duplicate and truncated lists, then supplies a matching receipt. The sender
validates the entire deterministic v1.0 envelope (1–8 distinct identities,
512 bytes maximum) before applying the matching 16-byte digest. The mixed
fixture's diagnostic entry has no local effect. The tests also interrupt
the process after a quarantine receipt and before publisher PUBACK.

This single-event drill omits status, Will, metadata, multi-record queue
scheduling and recovery envelopes. It supplies simulator evidence only.
Installed product, physical device and firmware qualification remain deferred.
