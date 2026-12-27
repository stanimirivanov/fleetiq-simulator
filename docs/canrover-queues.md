# Replay CANRover queue traces

The [offline sender](../src/session/canrover-queues.ts) models one synthetic
device under [platform revision 07acebad0a4275822950b55b9e480bf4732987f5](https://github.com/stanimirivanov/fleetiq-platform/blob/07acebad0a4275822950b55b9e480bf4732987f5/contracts/mqtt/canrover/v1/README.md#sender-timeline-at-the-approved-pin).
Run the following checks from the simulator root with the pinned Node version.

```sh
node --test tests/wire/canrover.test.ts tests/session/canrover-queues.test.ts
node --test tests/storage/canrover-queues.test.ts
```

The first command compares stable CBOR against the [pinned vectors](canrover-boot.md#reproduce-the-simulator-evidence)
and checks send order, topics, custody and clocks. The second interrupts the
real private MQTT spool before rename, after rename and after directory sync
at each journal boundary. A separate process exits at 59,999 ms. The next
writer replays the original T5 and queues a new boot after journaled E1.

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
   original acquisition fields. There is no publication clock. Changing
   a recipe requires a checkpoint version change.
3. Use the handle from `connect()` for the grant, PUBACKs, receipts and
   disconnect. Supply the exact device receipt topic and QoS 1 to `grant`.
   Each `send()` models one QoS 1 transmission, serving E then T, until
   it returns `undefined`. Only `puback` frees a broker slot while connected.
   Only a matching `receive` entry transfers custody. Both terminal outcomes
   count, with quarantine reported separately from successful ingestion.
4. Advance elapsed time with `advanceTo(ms)` before delivering events at
   that instant. Deadlines win ties. Expect connection loss at 30 s without
   a grant or PUBACK, or 120 s after the oldest unconfirmed send of either
   ring. Call `connect()` again after backoff and supply a fresh grant.
   The delay doubles from 5 s to 900 s before applying ±20% jitter.
   Supply reproducible draws from −1 to 1, defaulting to zero. Five minutes
   connected resets the delay.
5. Inspect `status("t")` and `status("e")`. Pending records have been sent
   at QoS 1 since boot. Unsent records await transmission on this connection.
   A reconnect can put the same sequence in both sets. A late matching
   receipt can then cancel its replay. The oldest hole holds the cursor.
   Every 5 s for E and 60 s for T, the sender journals only the contiguous
   confirmed prefix. Reboot replays all remaining rows.

## Check the live-copy boundary

Backlog begins above the shared MQTT slot limit (default four) in unsent
records **per ring**. It ends on the last queued send. During T backlog,
`capture` returns the immediate QoS 0 copies of new telemetry after the
grant. They never use slots, start timers or change receipt eligibility.

In the [approved trace](https://github.com/stanimirivanov/fleetiq-platform/blob/07acebad0a4275822950b55b9e480bf4732987f5/contracts/mqtt/canrover/v1/README.md#worked-trace-at-the-t-window-boundary),
T127 joins the backlog as T126 drains. Both T127 and T128 get live copies.
Only T127 can go to history while T0 holds the window. E7 still sends.
Confirm T0 and the cursor skips to T127. T128 now goes to history and can
earn a receipt. On reconnect, replay E7 then T127 at QoS 1 without history.

## Limits and recovery

The 13 MB T and 1 MB E budgets use 1,048,576 bytes per MB and charge
stable CBOR bytes. The model excludes flash framing, sector padding and
wear. It rejects an overflowing capture atomically and never wraps a u32
sequence. A full E ring can also prevent reserving another boot. Preserve
the directory and stop on failed writes, lost state or incompatible readers.
Close the old writer before reopening. To roll back, stop using the model
and retain its spool for a compatible reader.

[Simulator #114](https://github.com/stanimirivanov/fleetiq-simulator/issues/114)
owns recovery sends, stuck records and actual drops. The model omits the
later upstream progress probes and reconnect changes. It opens no sockets
and supplies no server, deployment or hardware evidence.
