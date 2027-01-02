# FleetIQ TCP v2.0.0-rc.3 wire fixtures

The simulator pins [platform commit 0f33a95](https://github.com/stanimirivanov/fleetiq-platform/tree/0f33a95833b4b3624069bdbc0e6978fa64d038b4/contracts/fleetiq-tcp/v2/vendor/FleetIQ-TCP-v2.0.0-rc.3)
and its unchanged `SHA256SUMS` digest
`ba9852ad2c5635bc75555ac798a284919574c4ebf18bd884c6504a7f7146a6ad`.
The four JSON files here come from that release's `vectors/` directory.
The manifest and vectors have a `.fixture` suffix to preserve their original
bytes. The [fixture reader](../../../tests/support/wire/fleetiq-tcp.ts)
checks the manifest first and verifies each file before parsing it.

Run `node --test tests/wire/fleetiq-tcp.test.ts tests/wire/codec8.test.ts`
from the simulator root with the pinned Node version and installed dependencies.
No platform checkout, network connection or board is needed.

## Baseline boundaries

- [CAN bodies](../../../src/wire/fleetiq-can.ts) encode and read CAN-only
  TELEMETRY items. Keep the original body for retries. `readCanRecord` returns
  `undefined` for malformed bodies and for other element profiles, including
  mixed GPS or I/O records. That result alone cannot decide custody.
- [Packet framing](../../../src/wire/fleetiq-tcp.ts) wraps complete bodies.
  The reader returns one owned packet and its consumed length, `need_more`
  for a partial prefix or `close_without_receipt` for a bad packet. Feed
  the remaining suffix back after a success. Discard pending bytes on close.
  Keep at most 1,280 bytes per incomplete packet.
- The reader checks envelope integrity, control fields, data identities and
  receipt syntax. TELEMETRY and EVENT bodies stay byte-exact, even for an
  identifiable item with invalid contents. A receipt carries the original
  digest. The session must still check direction, phase, socket ownership,
  outstanding identity and digest before releasing any record.

This profile covers the baseline exchange in §§2–5. It does not negotiate
optional features, process commands or start a transport. The CRC-16/ARC
calculation is shared with the existing wire layer. An independent test
implementation checks the CRC against the published bytes.

## Private session

Run `node --test tests/transport/fleetiq-tcp.test.ts` for the synthetic
loopback exercise. The [adapter](../../../src/transport/fleetiq-tcp.ts)
uses the existing TCP target policy and owns a fresh Effect scope per
connection. Plaintext exercises cannot establish production custody.

Call `runFleetIq(options, packet)` with a packet from the codec, a synthetic
`deviceId`, admitted `host` and `port`, and a `digest` callback returning the
32-byte SHA-256 of its Buffer argument. Omit the packet for one idle probe.
Only one invocation per device ID can run in the process. Supply a monotonic
millisecond clock with `now()` and `at(deadline, wake)` for deterministic
tests. The latter schedules asynchronously and returns a cancellation function.

The default is one attempt. Set `maxAttempts` for bounded retries. The
default exponential wait starts at one second. A custom `retryMs(failures)`
can include jitter. Both cap at 900 seconds. The one-hour default total
budget includes reconnects. Carry the returned failure count to a subsequent
run. The receipt and assembly waits default to 30 seconds each and the idle
probe interval to 120 seconds.

Inspect `outcomes` in original item order even when the exchange stops early.
Zero means ACCEPTED, one means QUARANTINED and null remains unresolved.
Retain the original bytes for unresolved records. The adapter retries only
those bytes after a new HELLO and accepting WELCOME. It does not own
persistent recovery, reset state or stuck-record scheduling.
