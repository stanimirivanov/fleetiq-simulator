# Replay CANRover software qualification

[Platform #771](https://github.com/stanimirivanov/fleetiq-platform/issues/771)
owns broker, PostgreSQL, isolated decoder, application and Inspect evidence.
Pin the simulator **squash commit** linked from
[simulator #115](https://github.com/stanimirivanov/fleetiq-simulator/issues/115)
and record `git rev-parse HEAD` in the lab manifest. Use the reviewed
[platform contract at 07acebad0a4275822950b55b9e480bf4732987f5](https://github.com/stanimirivanov/fleetiq-platform/blob/07acebad0a4275822950b55b9e480bf4732987f5/contracts/mqtt/canrover/v1/README.md)
and pin a compatible platform implementation separately.

## Check the sender independently

Use Node 24.18.0, pnpm 12.30.1, Linux and OpenSSL. Run from the simulator root.

```sh
pnpm install --frozen-lockfile
pnpm --dir harness install --frozen-lockfile --ignore-scripts
node --test tests/{wire,session,transport,cli}/canrover-qualification.test.ts
pnpm build
```

The controlled peer checks every scenario twice from clean state under
MQTT 3.1.1 and 5.0. It compares ordered hashes of complete MQTT packets in
memory and independently checks the events, stable bytes, Will, grant,
flags, PUBACKs and disconnects. The seed is fixed by the boot and sequence
origins below. No wall clock, random input or external broker sets sample
values or schedule time. [Original vectors and hashes](canrover-boot.md#reproduce-the-simulator-evidence)
cover T1–T3, T5–T6 and E1–E2. The remaining fields follow the
[pinned examples](https://github.com/dannypm/CANRover/tree/cd8a61068cdb5c573c13933947fbb4cfdf6633b9/docs/protocol/examples)
and [FMS §§4.3–4.9](https://github.com/dannypm/CANRover/blob/cd8a61068cdb5c573c13933947fbb4cfdf6633b9/docs/protocol/04-protocol-spec.md).

## Run one private case

Use **fresh, disposable, isolated state per case, version and repetition**.
The examples intentionally reuse device keys. Never combine cases with a
previous route's state, retained topics, subscriber session or database.
Commission a loopback-only broker with a localhost server certificate,
mutual TLS and exclusive ephemeral principals. Bind the synthetic device
certificate to client ID `CR1-000017`. Start the normaliser or independent
responder before the sender. Admit only these exact device grants below
`fms/v1/demo/dev/CR1-000017/`.

| Suffix | Writer | Contract |
|---|---|---|
| `meta`, `status` | Simulator | Retained QoS 1 including the status Will |
| `evt`, `alm`, `diag`, `tlm/hist`, `tlm/live` | Simulator | Non-retained QoS 1, plus QoS 0 copies on `tlm/live` only |
| `ack` | Normaliser or controlled responder | Non-retained QoS 1 to the device only |

Deny other writers, takeover, bridges, wildcard grants and aliases. Enforce
retention at the broker including for MQTT 3.1.1 live forwarding. Use
property-free receipts and SUBACK, a fresh clean session, one in-flight
publication per direction and a 1,024-byte sender packet limit. Keep the
normaliser's larger server limits. Each boot installs a retained offline
Will with `cn=1`, waits for the exact QoS 1 grant, then sends metadata and
birth. A successful run ends each connection with retained shutdown and
DISCONNECT. No commands or normaliser topics are granted to the device.

Outside the checkout use an owned 0700 directory and single-link 0600
UTF-8 `config.json` up to 16 KiB. Replace the PEM placeholders and select
the same approved port in the file and argument. Set `version` to `3.1.1`
or `5.0` and `scenario` to one name below.

```json
{
  "scenario": "live-first",
  "version": "5.0",
  "port": 8883,
  "ca": "<test broker CA PEM>",
  "cert": "<test device certificate PEM>",
  "key": "<test device private key PEM>"
}
```

```sh
node dist/cli.js canrover-qualify --config "$private/config.json" --allow-test-target 127.0.0.1:8883
```

Allow 30 real seconds for the handshake and grant together, then 30 seconds
per publisher PUBACK and 120 seconds per application receipt from send.
The sender serializes at most 12 publications per connection. Only queued
originals require a matching terminal receipt. Neither live QoS 0 nor state
messages earn one. An invalid reply, refusal, missing receipt or broken
connection stops this run. Check the original [boot drill](canrover-boot.md)
for controlled loss and explicit resume.

## Compare the timelines

E and T denote the event and telemetry rings. All times below are virtual.
The CLI reports `status` and the number of matching `accepted` receipts.
Expect `complete` and exit 0 only after the last exchange. Count a replay's
receipt again, but count the original observation only once.

### live-first and history-first

Boot 412 begins with E1129 and T17101. Birth has E [1129,1131] and
T [17101,17102]. Drain historical E1129 `device.boot` and E1130
`clock.anchor`. The latter maps 19,600 ms to UTC 1798105687600 ms.
T17101 was sampled at 18,500 ms, hence UTC 1798105686500 ms. Its frame
offsets are 0, 2, 4 and 6 ms. Boot time 850 ms resolves to 1798105668850.

At 742,300 ms capture T17102 with one T record still unsent. With one
slot this starts backlog. The history-first fault holds the immediate
live copy until after both history receipts.

| Case | Delivery order | First accepted T17102 evidence |
|---|---|---|
| `live-first` | Live T17102, history T17101, history T17102 | QoS 0, no history flag |
| `history-first` | History T17101, history T17102, live T17102 | QoS 1, `h=true` |

Expect one T17102 transaction and one application receipt for its QoS 1
copy. Stable digest `881ac5adda815509858d024b29752847` applies to both.
Then T17103 goes live at QoS 1. Shutdown at 780 s has E [1131,1131] and
T [17104,17104]. Expect **5** accepted receipts.

Use the [worked battery example](https://github.com/dannypm/CANRover/blob/cd8a61068cdb5c573c13933947fbb4cfdf6633b9/docs/server/06-decoding.md)
for slot `a1`, bus 0, ID list `example-battery` v1 CRC `46834516` and
catalogue hash `778f39368af46d84`. Keep acquisition separate from publication.

- T17102 starts at UTC 1798106400000 ms with GNSS age 1 s. Index 0 is
  81%, 1 is 51.12 V, 2 is −42.5 A and 3 is 27 °C. Index 7 at +2 ms
  is 12345.6 kW.h. At +5000 ms current is explicitly null with quality 3.
  The 3D fix at +9000 ms has latitude 50.12345°, longitude 10.23456°,
  altitude 99 m and 14 satellites. Publication is at +10300 ms.
- T17103 starts at 1798106411000 ms. Raw ID 0x404 changes at offsets
  0 and 6250 ms with flag 4 and counts 5 and 6. Expect sparse index 10
  samples [10,0,2] and [10,6250,3]. Other source samples are absent.
  Only the normaliser builds the decoded rows and sparse parts.

### offline-application

Pause the platform application consumer before starting. Keep the broker,
normaliser and receipt path running. Boot 412 sends E1129 then clockless
T17191 before the E1130 anchor. Use the same boot-only mapping above.
E1131 activates `can.bus_off` on bus 0 at 1798106430100 ms. E1132 clears
it at 1798106434300 ms with the same `aid=1131`. The clear snapshot
at uptime 766 s arrives **before** the held degraded snapshot at 762 s.
T17192 carries T5 diagnostics at 1798107300000 ms. The heartbeat at
1632 s lists no alarms and E [1133,1133], T [17193,17193]. Shutdown
follows at 1680 s. Expect **6** accepted receipts while the application
is offline. Resume the consumer and verify one historical pair, no
reopened alarm and one diagnostic. The simulator never controls the
application or asserts its progress.

### journal-replay

All three boots lack UTC. Never apply the other cases' anchors.

| Boot | Expected order and progress |
|---|---|
| 411 | E1128 and T16950 confirmed. Stop at 59,999 ms, after the 5 s E journal and just before the 60 s T journal. |
| 412 | E1129 then byte-identical T16950 from boot 411. A failed write consumes T16951. At uptime 1 s the change after birth at 0 s shows T [16952,16952,16951,16951]. E1130 reports one actual drop and acceptance closes it. Journal at 60 s. |
| 413 | Reformat T only. E1131 boot and E1132 `queue.reset` precede T0. End at 60 s with E [1133,1133] and T [1,1]. |

Expect **8** receipts for seven distinct originals, one explicit gap and
no synthetic publication for the lost sequence.

## Limits and recovery

Exit 3 means `incomplete` or `quarantined`. Exit 130 indicates cancellation,
2 invalid inputs and 4 a spool failure. Stop and fence on uncertainty.
Preserve private state for reconciliation. The locked `private-qualification`
journal rejects reuse. Its separate `canrover-qualification-v1` format
never opens or upgrades ordinary queue state. The [queue model](canrover-queues.md)
still upgrades v1 to v2 on reboot, which older readers cannot reopen.
Never roll back by rewinding a sequence. Disable the command, close test
sessions and dispose of only reconciled test state and ephemeral credentials.
Keep identifiers, keys, captures and raw reports out of shared evidence.

For [platform #772](https://github.com/stanimirivanov/fleetiq-platform/issues/772)
use these counts as a functional baseline alongside the separate
[recovery and backlog traces](canrover-queues.md#reproduce-the-recovery-handoff).
They give no load or latency verdict. Keep the independent publisher,
controlled responder, [provisional gateway](mqtt.md), TCP and UDP drills.
Deployment, firmware and physical support remain unqualified.
