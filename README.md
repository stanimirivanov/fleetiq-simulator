# FleetIQ simulator

For repository boundaries, agent instructions and verification commands, see
[AGENTS.md](AGENTS.md) and the [coding harness](harness/docs/HARNESS.md).

The simulator validates a versioned Codec 8 or Codec 8 Extended record offline or sends it to an
authorized local TCP listener using a private device identity file.
The [FleetIQ TCP rc.3 wire codec](contracts/fleetiq-tcp/v2/README.md) checks
raw CAN telemetry and per-record receipts offline. Its
[synthetic session](src/transport/fleetiq-tcp.ts) exercises one frozen
EVENT or TELEMETRY packet against a private TCP peer.
The [provisional MQTT gateway](docs/mqtt.md) publishes synthetic counts to an
explicitly permitted mutual-TLS test broker and retains unconfirmed events across restart.
The separate [CANRover boot drill](docs/canrover-boot.md) sends one pinned
synthetic event and resumes it until an application receipt transfers custody.
The [offline CANRover queue model](docs/canrover-queues.md) exercises
independent telemetry and event replay, stuck-record recovery and explicit
device losses with a controllable clock.
The [CANRover qualification scenarios](docs/canrover-qualification.md)
publish repeatable battery, alarm, status and journal timelines to an
explicitly approved loopback test broker over either MQTT version.

Linux is the supported runtime. Use the Node and pnpm pins in
[package.json](package.json) and the scanner release defined in
[secret scanner](harness/src/security/secrets.mjs). The
[CI workflow](.github/workflows/ci.yml) contains the Linux x64 scanner checksum.
Confirm actual tool versions against those definitions before verification.

```sh
pnpm install --frozen-lockfile
pnpm check
node dist/cli.js validate --config ./private-record.json
node dist/cli.js encode --config ./private-record.json --output ./private-frame.bin
```

Keep input and output in an owned private directory outside the checkout.
The CLI reads a regular UTF-8 JSON file of at most 16 KiB and creates an output
file exclusively with mode 0600. Success is silent. Invalid input and file
errors return status 2 with a fixed error category on stderr.

```json
{
  "schemaVersion": 1,
  "timestampMs": "0",
  "priority": 0,
  "longitudeE7": 0,
  "latitudeE7": 0,
  "altitude": 0,
  "angle": 0,
  "satellites": 0,
  "speed": 0,
  "eventId": 0,
  "io": []
}
```

Timestamp is a canonical decimal u64 string. Coordinates are signed degrees
scaled by 10⁷. Altitude and speed are raw unsigned 16-bit values. IO contains
up to 64 entries of the form `{"id": 1, "hex": "00"}`; values are exactly 1, 2,
4 or 8 bytes. The encoder groups entries by width and preserves order within
each group. It derives wire counts, length and CRC. See the
[Teltonika Codec 8 TCP examples](https://wiki.teltonika-gps.com/view/Codec#Codec_8).

For provisional generic Codec 16 **offline only**, add `"codec": "16"`,
`"profile": "generic-codec16-provisional"` and `"generationType": 5`. Event/IO
IDs widen to u16; fixed IO only, unique IDs, at most 64 entries and 255 TCP bytes.
Generation 3 is reserved. Existing network/device profiles reject this selector.
See [reference evidence and unresolved count-width conflict](contracts/reference-vectors.md);
this is not device or firmware conformance. `pnpm test:reference` checks the
literal vectors and independently adapted reference.

For Codec 8 Extended, add `"codec": "8e"` and `"variableIo": []` to the
record (including the nested `record` in a run config). Event and IO IDs then
admit 0–65535; group counts and IDs use two bytes. `io` retains the fixed
1/2/4/8-byte widths. `variableIo` contains `{ "id": 65535, "hex": "00010203ff" }`
entries of 1–256 bytes; these always use NX, even for a fixed-sized value.
The Extended profile rejects duplicate IDs across both lists, more than 64
combined entries and TCP frames larger than 1280 bytes. Values remain raw hex;
leading zeros and order within each group are preserved.

An absent `codec` or explicit `"codec": "8"` selects the original Codec 8
contract. `variableIo` is required only for Extended; unknown selectors and
cross-codec fields reject. `schemaVersion` remains 1: this is an additive
selector for this release, while older binaries reject the new fields.
See the [manufacturer's Extended format](https://wiki.teltonika-gps.com/view/Codec#Codec_8_Extended).
`pnpm test:platform /path/to/exact-platform-checkout` compares both codecs with
the pinned native decoder; that decoder rejects timestamps above signed i64
while the offline encoders retain exact u64 values.

`pnpm check` enforces the verification floor, style, strict types, architecture,
build, tests, coverage, redacted secret scanning and current dependency advisories.
The quality thresholds are defined in [CONSTRAINTS.md](harness/docs/CONSTRAINTS.md).
[coverage runner](harness/src/verification/coverage.mjs) enforces them in separate wire,
session/transport and CLI groups, with exact suite/source inventories.

## Send one record over TCP

Run `node dist/cli.js run --config ./private-run.json` against an authorized
local listener. The version 1 run config contains these fields:

| Field | Value |
| --- | --- |
| `schemaVersion` | `1` |
| `record` | The complete version 1 record shown above |
| `deviceId` | A logical name, such as `sim-a` |
| `identityFile` | A filename beside the config, containing a JSON object mapping that one logical name to its 15-digit device identity |
| `target` | Optional `{"transport":"tcp","host":"127.0.0.1","port":55027}` (default). Literal `127.0.0.1`, `::1`, or the exact Compose service name `tcp-ingestion` are accepted |
| `retry` | Optional overrides for `ackDeadlineMs`, `maxAttempts`, and `totalDeadlineMs`. Defaults are defined in [session policy](src/session/state.ts) |
| `connectionPolicy` | Optional `single-batch` (default) or `persistent-compliant-peer` |

For the isolated deployment demo, `tcp-ingestion` resolves through IPv4 DNS once
per connection attempt. Every returned address must be loopback or RFC 1918
private space; public, link-local, mixed and empty answers fail closed. The socket
uses the validated numeric address without a second lookup. Arbitrary hostnames
and non-loopback literal addresses remain rejected. The default stays loopback.
DNS admission restricts destinations; it does not authenticate the peer. Use the
approved isolated Compose network and authorize the target before sending.

Keep both files in an owned private directory. The identity file must be owned
by the current user, have no group or other permissions, and be a regular
file. Use `chmod 600` on Linux. Each input is capped at 16 KiB.

The client sends a length-prefixed login and waits for acceptance before
sending the frame. One exact four-byte count completes the batch. A refusal
ends the run. After an uncertain reply the client closes the socket before
retrying the same bytes. By default it closes the socket after success as well.
Persistent mode is for peers that emit exactly one ACK per batch. Count-only
ACKs cannot distinguish an unsolicited duplicate of an earlier equal-count
batch on a reused connection. This command sends one batch per run.

Exit 0 prints a receipt for the wire ACK. Exit 1 reports a redacted
`internal-error` for an unexpected defect. Exit 2 is invalid input, 3 is a
session failure, and 130 is cancellation. A retry can result in duplicate
acceptance if the peer received a frame and its ACK was lost. Projection and
browser verification are separate.


Expected failures keep their existing exit codes and fixed categories. Run
validation proceeds through arguments, config file and schema, record, private
identity file, then session bounds and transport. The first failing stage wins.
Filesystem failures are classified at the operation that produced them.
Unexpected defects produce only `internal-error`, without a stack trace or
exception text.

The wire layer exposes the AVL payload separately from the TCP envelope.
`Codec8Frame` admits TCP frames through codec-specific factories and retains a private
copy of its bytes and declared count. Transport accepts these frames and
continues to accept raw Buffer inputs through wire validation.
`fromBytes` remains Codec 8 only; `fromExtendedBytes` explicitly admits Codec 8E.
Transport snapshots admit either codec, with Extended IO structure checked too.

A receipt counts each locally acknowledged record once, even if it was sent
several times. After a connection failure without an ACK, remote acceptance
is unknown. Exhausted runs emit a failure and no success receipt. The receiver
may already have accepted some or all transmitted records.

## Restricted simulator image

`pnpm image:qualify` builds and qualifies a local Linux AMD64 image. It needs
Docker, native `tar`, Gitleaks 8.30.1 and Trivy 0.76.2 on PATH, plus network access
to the pinned base images and current vulnerability database. The PR image
workflow installs checksum-pinned scanners and runs the same command; it does
not publish an image. Keep `pnpm check` and `pnpm security` as the source gates.

Run `pnpm image:qualify --preflight` before pushing to see the same diagnostics
without replacing a local qualification receipt. With [Git hooks enabled](harness/docs/HARNESS.md),
`git config --local fleetiq.imagePrePush warn` runs this check on branch pushes.
Use `required` to block failed pushes. Docker checks default to `off` locally.
CI always enforces the image gate. A rejected scan reports total blocking
vulnerabilities and secret findings, with up to five sanitized advisory IDs,
package names, installed versions and fixes. `fix=unavailable` means the
scanner supplied no fixed version. Secret matches and paths stay private.

#### Temporary simulator locale assessment

[Debian CVE-2026-146838](https://security-tracker.debian.org/tracker/CVE-2026-146838)
affects wide-character conversion in glibc locales using CP1255 or CP1258.
The reviewed Linux AMD64 image contains both conversion modules and Node
imports `setlocale`. Neither supplies the compiled locale data needed to
select those encodings. A read-only probe on December 23, 2026 accepted
`C` and rejected `yi_US`, `yi_US.CP1255`, `CP1255`, `CP1258` and `vi_VN.CP1258`.

Only one HIGH Debian finding for unfixed `libc6 2.41-12+deb13u6` can use this
assessment. Qualification matches the Trivy package inventory and checks all
remaining findings again. It exports a stopped container by image ID, checks
the first 14 Distroless layer identities, environment, Node and libc hashes,
and uses GNU tar to reject locale archives, individual locale data, preload
files and native Node add-ons. The original scan stays intact. The receipt
records the image-specific OpenVEX statement in `vex.document`. Publication
rechecks that statement and its expiry before authentication.

The assessment excludes external locale mounts, loader/environment overrides
and added native code. It expires **2027-01-22 00:00 UTC**. A reported fix
also blocks its use immediately. Update the pinned base, rerun qualification
and retire the exception when a fixed image is available. If verification
fails, review the changed runtime before updating any expected hashes.

The gate runs validate, encode and bounded loopback TCP login/frame/ACK through
the compiled CLI with a read-only root, UID/GID 65532, no capabilities,
no-new-privileges, no external network, and bounded memory/CPU/processes. It scans
HIGH/CRITICAL vulnerabilities and secrets, scans all saved layers for known
secret patterns and supported identity JSON/IMEI assignments, and requires a deleted-layer
identity canary to fail. Scanner errors fail qualification. No hardware or
installed-product acceptance is implied by this synthetic peer.

A successful gate writes `.verification/image.json`: Git revision, actual source
fingerprint, clean/dirty status, local image ID, platform and completed checks.
The sanitized receipt is also printed in CI logs. The source fingerprint hashes sorted Git-visible paths and their length-delimited
bytes. Ignored files never enter the frozen build context; symlinks and private
artifact names are rejected. Dirty candidates are explicitly identified and do
not claim to be committed source. A local image ID is not a registry digest.
The JavaScript-only runtime removes dependency documentation comments, TypeScript
sources/types and source maps using the existing TypeScript parser. Executable
strings, package metadata and licenses remain; real secrets in code still fail
scanning. No new JavaScript dependency is added. The Dockerfile pins all upstream image digests. The final Debian base omits
system OpenSSL because Node bundles its own. The image retains the GCC runtime
libraries with their Debian package records and licenses. JavaScript dependencies
use the frozen lockfile. Future publication and immutable registry-reference qualification
require a separate maintainer action.

For operator runs, keep configuration, identities and outputs outside the checkout
and image. Mount private inputs read-only; give identity files mode 0600 owned by
the container's effective UID (the CLI verifies both). For bind mounts owned by a
nonroot host user, explicitly set Docker `--user` to that user's UID:GID. Retain
`--read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 64
--memory 256m --cpus 1`; mount only a bounded output directory for `encode`.
`run` needs network access to the explicitly authorized TCP target. The image's
entrypoint accepts the existing `validate`, `encode` and `run` CLI arguments.

## Publish the qualified image

After merging reviewed source, a maintainer can dispatch **Publish immutable
simulator image** on `main`. Leave `source_revision` blank to use the exact main
SHA at dispatch, or provide that same full SHA. A different branch/revision,
main advancing during qualification, dirty source or a commit without a merged
PR fails admission. The workflow runs `pnpm check` and `pnpm image:qualify`
before authenticating or pushing to GHCR.

Publication uses `GITHUB_TOKEN` with job-scoped package write permission and an
isolated temporary Docker configuration. It pushes a unique source/run/attempt
tag, pulls the registry digest and verifies that the image ID, source labels,
fingerprint and platform match qualification. The run summary reports the
immutable `ghcr.io/stanimirivanov/fleetiq-simulator@sha256:...` reference, source
SHA and fingerprint for the deployment lock. `.verification/publication.json`
is sanitized local evidence; failed attempts remove any stale publication receipt.
A failed read-back is not a qualified publication, even if a push allocated bytes.
No publication runs on PRs or automatically after merge, and no environment is
promoted. The first hosted publication and GHCR package access remain maintainer
qualification actions after this workflow merges.

## Route and model playback (SIM-PR9)

The pure scenario API generates Codec 8E record inputs from bounded GeoJSON,
versioned phases and the documentation-derived FMB920 profile. It supports speed,
stops/ignition, explicit looping, GPS-loss state and exact device-clock drift.
See [the playback contract](docs/scenario-playback.md),
[normal-day scenario](scenarios/normal-day.json) and
[reviewed IO catalogue](profiles/fmb920-docs-v1.json). This API does not claim
hardware fidelity; capture/send scheduling uses the [capture and batching APIs](docs/capture-batching.md).


## Capture and bounded batching (SIM-PR10)

`capture` yields independent virtual capture/send ticks. `BatchQueue` freezes
Codec 8E records and assembles FIFO packets under record/byte limits, retaining
pending records until explicit acknowledgement. `createClock(1)` maps real-time
elapsed milliseconds; scales 2–1000 explicitly accelerate virtual simulation.
See [the API contracts and composition](docs/capture-batching.md). The CLI still
accepts its existing single-record config; durable run/spool integration is described in [offline recovery](docs/offline-recovery.md).

## Durable offline recovery (SIM-PR11)

`run` and `resume` accept a private accelerated playback config with bounded
checkpointing, frozen pending packets and atomic ACK/cursor commits. See the
[run template](scenarios/offline.json) and [recovery contract](docs/offline-recovery.md).
Existing single-record CLI configs stay compatible. Recovery may repeat remote
acceptance after an uncertain ACK; it does not claim exactly-once delivery.

## Deterministic faults (SIM-PR12)

An explicit authorized-local `fault` command applies packet-ordinal CRC, truncation,
split, duplicate, late-time, identity and disconnect actions after valid encoding.
It reports sanitized observations separately from delivery receipts. See the
[fault contract](docs/fault-scenarios.md) and [action example](scenarios/faults.json).

## Fleet scheduling (SIM-PR13)

The explicit `fleet` command rotates private independent devices through two
product slots, or up to 100 explicitly authorized reference-peer slots. Retries
release slots; fixed aggregate metrics distinguish simulated loss and transport
failures. See [the fleet contract](docs/fleet.md) and [private-run template](scenarios/reconnect-storm.json).
`pnpm test:bounds` measures actual RSS, FDs and CPU; canonical `pnpm check` includes it.

## UDP reference peer (SIM-PR14)

The explicit `udp` command encapsulates validated AVL bodies and accepts only
source/ID/count-correlated datagram ACKs from a selected loopback reference peer.
FleetIQ compatibility targets remain TCP-only. See [the UDP contract](docs/udp.md)
for private configuration, retry/rollover behavior and qualification limits.

## Read-only command fixture

`node dist/cli.js command-fixture --config /absolute/private/run.json` opts into
one Codec 12 `getinfo` exchange after a single record's exact AVL ACK. Use the
ordinary private TCP run-file shape above, a literal loopback target,
`retry.maxAttempts: 1`, and the default `single-batch` connection policy.
Playback, UDP, fleet, retries, persistent sessions and the Compose/product target
are excluded. Ordinary `run` continues to retire its socket after ACK.

The independent server may fragment the request or coalesce it with the final
ACK. The fixture admits only the 27-byte, type 05, single `getinfo` request with
valid lengths/counts/CRC; buffers are bounded and the existing per-exchange and
whole-run deadlines apply. It sends a type 06 response containing only
`SIMULATOR:read-only`, then closes. It never executes command text, invokes a
shell, changes configuration, or reads device/system information. Invalid input
returns `invalid-command` (status 3); missing commands return `command-timeout`.
Success emits the existing sanitized acknowledgement receipt only after the
response write completes. This fixture is not installed-product command support
or physical-device qualification.

Wire literals follow the [manufacturer Codec 12 examples](https://wiki.teltonika-gps.com/view/Teltonika_AVL_Protocols#Codec_12).
`pnpm test:reference` checks the published request/response vectors; canonical
`pnpm check` also covers state, independent TCP peer, cancellation and CLI tests.
