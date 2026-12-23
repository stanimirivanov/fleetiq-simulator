# Simulator quality constraints

These thresholds preserve the approved simulator baseline. Gate and threshold
changes require separate review or explicit approval in the owning PR. Record
any approved exception with scope, owner, reason, expiry and a removal issue.

| Control | Required result | Enforcement |
| --- | --- | --- |
| Style and types | Biome clean with named exports, strict no-emit check for source, tests and tooling, erasable TypeScript syntax; descriptive source/tooling JSDoc and comment spacing | `pnpm lint`, `pnpm typecheck` |
| Source ownership | Closed import direction and external allowlists, no cycles | `pnpm architecture` and architecture fixtures |
| Build | ESM emitted successfully | `pnpm build` |
| Wire, scenarios, telemetry, storage, packaging and session/transport coverage | Each coverage group at least 90% lines and 85% branches | `pnpm test:coverage` |
| CLI coverage | At least 80% lines | `pnpm test:coverage` |
| Secrets and dependencies | Zero scanner findings, no known high or critical advisories, scanner errors fail | `pnpm security` with pinned Gitleaks and live pnpm audit |

Keep regression assertions, test discovery, redaction and bounds intact. Review
test deletions, skipped cases, suppression directives, threshold changes and
dependency additions explicitly. The import gate checks module dependencies.
It does not prove runtime purity, shell safety or protocol correctness. Those
properties require behavioral tests and review.

`pnpm test:bounds` enforces the approved fleet qualification envelope with actual
Linux measurements (256 MiB RSS, one CPU affinity, 2/100 profile slots and bounded
FD/elapsed cleanup). It is part of canonical `pnpm check`; retain its negative
controls and do not replace observations with device-count estimates.


## Live dependency audits

The [issue #96](https://github.com/stanimirivanov/fleetiq-simulator/issues/96)
picomatch exception expired on 2026-11-25. The archived record is disabled.
Only synthetic tests supply approval to exercise the exact historical controls.
The live harness accepts zero high or critical findings, even if the clock
regresses. Both package audits include the pinned package manager.

Keep the exact manifest and lock fingerprints in `harness/src/security/audit.mjs`
in sync after reviewing dependency changes. Verify both frozen installs and run
`pnpm security`. For a private diagnosis run `pnpm --dir harness audit --audit-level high`.
The canonical gate also rejects malformed or unavailable reports, changed inputs
and repository-local audit configuration. It retains raw native reports in
private temporary directories. Never publish them.
