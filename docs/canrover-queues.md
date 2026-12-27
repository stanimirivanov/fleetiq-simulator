# Replay CANRover queue traces

The [offline sender](../src/session/canrover-queues.ts) models one synthetic
device under [platform revision 07acebad0a4275822950b55b9e480bf4732987f5](https://github.com/stanimirivanov/fleetiq-platform/blob/07acebad0a4275822950b55b9e480bf4732987f5/contracts/mqtt/canrover/v1/README.md#sender-timeline-at-the-approved-pin).
Run the following checks from the simulator root with the pinned Node version.

```sh
node --test tests/wire/canrover.test.ts tests/session/canrover-queues.test.ts
node --test tests/storage/canrover-queues.test.ts
node --test tests/session/canrover-recovery.test.ts
```

The first command compares stable CBOR against the [pinned vectors](canrover-boot.md#reproduce-the-simulator-evidence)
and checks send order, topics, custody and clocks. The second interrupts the
real private MQTT spool before rename, after rename and after directory sync
at each journal boundary. A separate process exits at 59,999 ms. The next
writer replays the original T5 and queues a new boot after journaled E1.
The third command drives the [recovery traces](../tests/session/canrover-recovery.test.ts)
below. All deadlines use injected time. No real wait or broker is needed.

## Drive a schedule

Use one `CanRoverQueues` instance per boot and one exclusive `MqttStore`
in a disposable private directory outside the checkout. Keep it separate
from the [boot drill](canrover-boot.md) and [gateway](mqtt.md). Supply
`sha256: bytes => hash("sha256", bytes)` from Node's `node:crypto`.
The [session traces](../tests/session/canrover-queues.test.ts) show the calls.

1. Provision an empty spool with `start: { b: 412, e: 6, t: 0 }` to start at
   boot 412 with E6 and T0 next. The sender reserves the boot and its first
   event together before any connection. A later `start: "reboot"` increments
   the boot, continues both sequences and forgets volatile confirmations.
   Only use `reset: "t"` or `reset: "e"` on reboot to simulate loss of that
   ring. This discards its retained records and queues a `queue.reset` event
   after the new boot event. Other failures never trigger a reset.
2. Call `capture` with an ordered list of synthetic sample kinds. The model
   uses fixed T3 telemetry, T5 diagnostics, E2 alarms and a `clock.step` event.
   It persists compact versioned recipes with the original boot and implicit
   contiguous sequence. The recipe reconstructs stable CBOR, including the
   original acquisition fields. The ordinary model has no publication clock.
   Only the [qualification profile](canrover-qualification.md) accepts
   optional UTC milliseconds on capture or send. These apply to live copies
   or ordinary publications and stay outside the journal and digest. Changing
   a recipe requires a checkpoint version change.
3. Use the handle from `connect()` for the grant, PUBACKs, receipts and
   disconnect. Supply the exact device receipt topic and QoS 1 to `grant`.
   Each `send()` models one QoS 1 transmission, serving E then T, until
   it returns `undefined`. Repeat this loop after advancing time or accepting
   a receipt to pick up newly eligible retries. Only `puback` frees a broker slot while connected.
   Only a matching `receive` entry transfers custody. Ordinary and normal
   recovery records accept either terminal outcome. Stored recovery requires
   quarantine. Report quarantine separately from successful ingestion.
4. Advance elapsed time with `advanceTo(ms)` before delivering events at
   that instant. Deadlines win ties. Expect connection loss at 30 s without
   a grant or PUBACK, or 120 s after the oldest unconfirmed ordinary send of either
   ring. Call `connect()` again after backoff and supply a fresh grant.
   The delay doubles from 5 s to 900 s before applying ±20% jitter.
   Supply reproducible draws from −1 to 1, defaulting to zero. Five minutes
   connected resets the delay.
5. Inspect `status("t")` and `status("e")`. Pending records have been sent
   at QoS 1 since boot. Unsent records await transmission on this connection.
   A reconnect can put the same sequence in both sets. A late matching
   receipt can then cancel its replay. The oldest hole holds the cursor.
   Every 5 s for E and 60 s for T, the sender journals only the contiguous
   confirmed or explicitly lost prefix. Reboot replays every remaining
   record, skipping loss markers.

## Check the live-copy boundary

Backlog begins above the shared MQTT slot limit (default four) in unsent
records **per ring**. It ends when the last unsent record is sent,
confirmed by a late receipt or explicitly lost. A deferred recovery
remains unsent even when later records can pass it. During T backlog,
`capture` returns the immediate QoS 0 copies of new telemetry after the
grant. They never use slots, start timers or change receipt eligibility.

In the [approved trace](https://github.com/stanimirivanov/fleetiq-platform/blob/07acebad0a4275822950b55b9e480bf4732987f5/contracts/mqtt/canrover/v1/README.md#worked-trace-at-the-t-window-boundary),
T127 joins the backlog as T126 drains. Both T127 and T128 get live copies.
Only T127 can go to history while T0 holds the window. E7 still sends.
Confirm T0 and the cursor skips to T127. T128 now goes to history and can
earn a receipt. On reconnect, replay E7 then T127 at QoS 1 without history.

## Reproduce the recovery handoff

Use [platform 07acebad](https://github.com/stanimirivanov/fleetiq-platform/blob/07acebad0a4275822950b55b9e480bf4732987f5/contracts/mqtt/canrover/v1/VERIFY.md)
and [draft §4.8.7](https://github.com/dannypm/CANRover/blob/cd8a61068cdb5c573c13933947fbb4cfdf6633b9/docs/protocol/04-protocol-spec.md#L806-L834).
Start each trace with a new spool. Keep the synthetic device, grant and
PUBACK procedure above. Use the normal receipt topic and flags even for
recovery. Every `recover` is QoS 1, non-retained, without outer `tp` or `h`.
The digest covers the exact binary `raw`. A wrapper digest cannot settle it.

| Input | Expected observation |
| --- | --- |
| Boot 411, E0, T16950. Confirm the boot, send one T3 batch at 0, 125, 255, 395 and 555 s. Confirm two new E records 119,999 ms into each wait. | Five 120 s timeouts, one count each. Backoff of 5, 10, 20, 40 and 80 s. At 755 s the next grant produces the pinned 182-byte normal recovery. Either matching terminal outcome releases T16950. |
| During each wait confirm only records sent earlier, or give only PUBACKs. | Keep the original queued and use outage backoff. No progress probe. At equal virtual times the order of API calls determines which records were sent during the wait. |
| Boot 411, T16952. Call `captureUnencodable("t")`. | Immediately use the pinned 99-byte stored recovery after the grant. Version 1 supplies the 24-byte little-endian header and invalid array body. Version 2 in `captureUnencodable("t", 2)` models a device-readable layout opaque to the server. Only a matching `quarantined` releases either. |
| Withhold that receipt for 120 s, even without progress. | `status("t")` reports `reason: "queue.stuck"` and the stuck positions. T16952 pins the window. E, T through offset 127 and live copies continue. Retry at 3,600 and 7,200 s from the initial send. A late quarantine cancels the next retry. |
| Recover E1 at 0 and 3,600 s, then try ten distinct T records at 3,601 s. Confirm E1 and the first nine T recoveries. | T16959 waits as stuck. The same device has ten distinct records in the rolling day. A repeat refreshes one slot. At 90,000 s the next send admits T16959. A reboot instead clears all RAM counts, timers and stuck reasons and replays retained recipes. |

The hour runs from each recovery transmission. A time jump makes one
retry due. It never simulates unseen sends or acknowledgements. As in the
draft, a fresh connection rewinds all unconfirmed work, including recovery.
Only the oldest ordinary hole can force a receipt reconnect. This model
does not apply the later upstream progress probes, alternative reconnect
and backoff rules, or the extra progress condition on a missed recovery.

## Distinguish device loss from quarantine

- `skipStuck(ring, sq)` models local USB action only on a currently stuck
  position. The second call returns false. There is no remote command.
- `captureWithOverflow("tlm")` explicitly allows the minimum oldest-first
  overwrite needed for one capture. A T ring starting at zero with one
  25-byte stored record and 116,633 T3 batches has 117 bytes left. The next
  118-byte batch overwrites just T0. If T0 was stuck, both `recs` and
  `stuck` become one. A late receipt does nothing. E continues independently.
- `failWrite(ring)` consumes one sequence without a publication. It extends
  the range and increments only `recs`. This is a modeled NOR gap. Failures
  writing the simulator's own spool still stop the writer.

Each ring's `status` includes the inclusive open `drop` range and counts
while reporting is outstanding. After grant and backlog drain the model
queues one `queue.dropped` event on E when space permits. A zero stuck
subset is omitted on the wire. An accepted report closes only its frozen
losses. Further losses remain open. Quarantine releases that event alone
and schedules a fresh sequence after 900 s or on the next grant, whichever
comes first, even during a new backlog. A report lost with E leaves the
covered T range open.
An unjournaled report replays after reboot like other E records. Once its
range has moved to a new report, an old receipt cannot close that range.
Quarantine of ordinary data never increments either loss count.

## Limits and rollback

The 13 MB T and 1 MB E budgets use 1,048,576 bytes per MB and charge
stable CBOR bytes or the exact stored bytes. Overflow is record-granular.
The model excludes flash framing, sector padding and wear. Ordinary
`capture` still rejects overflow atomically. The existing journal bounds
of 125,000 T and 13,000 E positions include gaps. Sequences never wrap.
An explicit loss that would exceed the u32 report count fails before commit.
A full E ring can prevent reserving another boot or report.

The first successful boot with this version reads a valid v1 queue spool
and writes v2. Older readers cannot reopen v2. Use a disposable directory
for qualification. Preserve it and stop on failed writes, lost state or
incompatible readers. For rollback close the writer and keep its spool
for a compatible reader. Do not rewind a live sequence by restoring old
files. The separate boot drill and provisional gateway formats are unchanged.

[Platform #771](https://github.com/stanimirivanov/fleetiq-platform/issues/771)
can pin the merged simulator revision and run these traces before integration.
The model opens no sockets and supplies no server, deployment or hardware evidence.
