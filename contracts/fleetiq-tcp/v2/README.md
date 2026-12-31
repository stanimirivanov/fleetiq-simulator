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
