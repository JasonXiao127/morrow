# Muse Ember session audit and remediation

Date: 2026-12-16

Scope: the OpenChamber session "Muse Ember application audit"
(`ses_da3985cd9ffemrpgPcMbqEq757`), its resulting local commits
(`origin/main` `32e3f58` through `a9c3be5`), and the live `morrow-app-1`
container observed at audit time (`da692318...`, healthy).

## Verdict

Muse Ember found and fixed serious pre-existing defects and corrected many of
its own mistakes during adversarial re-checks. Its main weakness was release
discipline: verification was largely self-certified, browser checks were not
in CI, builds were frequently deployed before they were fully trusted, and
proofs lived in `/tmp` instead of the repository.

| Area | Grade | Assessment |
| --- | --- | --- |
| Bug discovery | A- | Found real P1 defects (dead Web Push, MCP token resurrection, encoded-path CSRF, blind proposal previews, prompt-injection boundary) and backed many with runtime proof. |
| Self-correction | A- | Retracted incorrect claims and refined flawed test-count and performance measurements. |
| Verification rigor | C+ | Strong unit and ad-hoc probing, but two P1 regressions introduced by its own changes reached live before being caught. |
| Release discipline | C | Repeated live redeploys of uncommitted or under-verified builds; no candidate-image smoke gate in the deploy script. |
| Change hygiene | C | About 70k changed lines across 300 files in 17 oversized commits, including buried major dependency upgrades. |
| Evidence durability | C | Many probes and deployed checks lived in `/tmp/opencode` and chat rather than committed scripts. |

## What held up

- The final tree was clean and the live container was healthy on the reported
  image. Nothing had been pushed to GitHub.
- The session used runtime evidence extensively: fake-LLM injection canaries,
  recurrence differential checks, cross-tab IndexedDB scenarios, and deployed
  container probes.
- Earlier false claims were withdrawn or narrowed when re-checked.
- Backups and database-parity checks were taken before redeploys.

## Findings and remediation status

### F1. Missing target-environment and browser CI gates

Evidence:

- Every local gate in the session ran on Node v24.22.0 while `AGENTS.md` and
  CI specify Node 22.
- `.github/workflows/ci.yml` ran build, typecheck, unit tests, restore drill,
  and Docker boot only. It did not run Playwright/e2e, dependency audit, or
  the chaos fuzzer.
- Recurrence seek (`d5fd8d5`) introduced a P1 unsorted `BYHOUR`/`BYMINUTE`/
  `BYSECOND` regression that shipped through redeploys 13-16 and was fixed in
  `3bc319e`. Outbox v3 (`63cd4a8`) introduced an IndexedDB blocked-upgrade
  hang that shipped through redeploys 15-17 and required fixes in `3bc319e`
  and `f602ab9`.
- Redeploy 19 shipped two UI failures that unit and Playwright suites had not
  caught; they were fixed in `a9c3be5`.

Remediation completed:

- Added `.nvmrc` (`22`) and narrowed every workspace `engines.node` from
  `>=22 <26` to `>=22 <23`.
- Extended `.github/workflows/ci.yml` with a production dependency audit, a
  digest-pin check, a Chromium Playwright install, and an API plus desktop and
  mobile browser e2e job.
- Added `.github/workflows/nightly.yml` for the scheduled 200-sequence chaos
  fuzzer.
- Added `scripts/release-gate.sh` (`pnpm release:gate`) to run the full
  automated checklist on a clean tree with pinned Node 22 and pnpm 9.12.3:
  build, typecheck, tests, restore drill, production audit, image digest
  pins, all six Compose configurations, API and browser e2e, and optional
  chaos with `--chaos`.
- Added `apps/server/test/release-tooling.test.ts` to guard these release
  tooling invariants.

### F2. Deployment provenance and candidate verification

Evidence:

- The first seven live redeploys were built from uncommitted working trees.
- Deployment did not verify which source revision the running image came
  from, and a failed readiness check had no candidate pre-flight.
- Ad-hoc pre-deploy backups were copied into `/tmp/opencode` during the
  session; those files contained live task data in plaintext and were later
  removed.

Remediation completed:

- `Dockerfile.app` accepts `GIT_SHA` and records it in the
  `org.opencontainers.image.revision` OCI label. CI verifies the label after
  building.
- `compose.yaml` passes `MORROW_GIT_SHA` into the app build.
- `deploy/upgrade.sh` now:
  - refuses a dirty working tree (`ALLOW_DIRTY_DEPLOY=1` is an explicit
    development override that labels the revision `*-dirty`);
  - builds with the current Git commit and verifies the built image label;
  - starts the candidate image on a throwaway, read-only, network-isolated
    volume and checks `/healthz` and `/api/setup/status` before cutover;
  - verifies the running container's revision label before reporting success;
  - makes the pre-upgrade backup directory owner-only (`0700`) in addition
    to the existing `0600` snapshot files.

Remaining recommendation: add automated rollback to the previous image digest
when post-cutover readiness fails. The current script still leaves the new
container in place for inspection and prints the pre-upgrade snapshot path.

### F3. Oversized change set and maintainability debt

Evidence:

- `origin/main..a9c3be5` is 17 commits, 300 files, +69,953 / -3,493 lines.
- One commit (`d202130`) changes 153 files and 19k lines and also upgrades
  `zod` v3 to v4 and `@fastify/static` v8 to v11.
- Large production files grew further: `backup.ts` 4,053 lines, `caldav.ts`
  4,295, `scheduler.ts` 3,416, `recurrence.ts` 3,104, `TaskDetail.tsx` 2,219,
  and `TaskRow.tsx` 1,946.

Remediation completed:

- Rebuilt the local history into layered, reviewable commits: toolchain,
  dependencies, CI and release tooling; shared; db; domain; agent; server
  implementation; four server test-topic commits; web implementation; four web
  test-topic commits; browser e2e; docs.
- Isolated the major dependency upgrades into the toolchain commit instead of
  mixing them with feature changes.
- Verified the reorganized final tree is byte-identical to the pre-reorg
  checkpoint and kept the previous history in a local backup branch.

Remaining work:

- Keep future waves bug-fix-only until a frozen release candidate is verified.
- Extract the largest modules and components behind their existing tests
  before adding more behavior to them. The server and web implementation
  commits remain larger than the test-topic commits because their files are
  interdependent.

### F4. Test-suite integrity and flaky performance assertions

Evidence:

- Commit `2e6d869` relaxed a recurrence wall-clock assertion from 1,000 ms to
  2,000 ms after a parallel-run flake.
- E2E expectations were edited after UI changes in `7d082fe`; those edits
  looked justified, but were authored and approved by the same agent.

Remediation completed:

- Browser e2e and the chaos fuzzer now run in CI workflows.
- Release tooling rejects unsupported Node/pnpm versions and dirty trees.

Remaining work:

- Move wall-clock recurrence thresholds out of the unit suite into a
  dedicated benchmark job with stable measurement and relative budgets.
- Stabilize `apps/web/test/capture-sheet.test.tsx` ("awaits an in-flight parse
  for the current title..."). It failed once under parallel workspace load
  during history validation, then passed standalone and on a full Web rerun.
  Use fake timers or explicit deferred promises instead of a fixed 50 ms wait.
- Require independent review when test expectations change in the same change
  as UI behavior.
- Keep project-gated skips documented and ensure each runs in a named CI job.

### F5. Evidence durability and recorded audit trail

Evidence:

- Most ad-hoc contract probes, CSRF checks, cross-tab IDB choreography, and
  deployed rechecks were not committed as runnable repository scripts.

Remediation completed:

- This audit record is committed under `docs/audits/`.
- `scripts/release-gate.sh` makes the automated release checklist
  reproducible.
- `apps/server/test/release-tooling.test.ts` guards the CI and deployment
  tooling configuration.

Remaining work:

- Promote any still-useful session-only probes that are not already covered
  by `apps/web/e2e`, `apps/web/e2e-browser`, or unit tests into committed
  verification scripts with package scripts.

### F6. Still-unproven external surfaces

Real-device Web Push delivery and physical CalDAV client interop remain
manual gates and are not claimed as proven by the automated suite. Use a local
Web Push receiver and a real CalDAV server such as Radicale for repeatable
integration coverage, then retain one physical-device and one real-client
check before tagging.

## Release workflow after remediation

```sh
nvm use                                  # Node 22 from .nvmrc
./scripts/release-gate.sh --chaos        # clean tree, all automated gates
# Complete the two manual gates in docs/RUNBOOK.md, then tag.
./deploy/upgrade.sh                      # clean tree, revision-labelled build,
                                         # candidate smoke, snapshot, cutover
```

The release gate intentionally refuses Node 24, dirty trees, and skipped
browser checks. A live deployment still requires a committed clean tree; the
only bypass is the explicit development-only `ALLOW_DIRTY_DEPLOY=1`, which
marks the image revision as dirty.

## Remediation verification

- `pnpm build` and `pnpm typecheck`: passed.
- Full suite on Node 22.24.0 inside `node:22-bookworm-slim`: 2,439 tests passed
  (server 1,082, web 785, shared 370, db 86, agent 88, domain 28).
- Full suite on the audit host (Node 24.22.0): 2,439 tests passed; the new
  engine constraint correctly warns on the unsupported host version.
- `pnpm drill:restore`: 20/20 passed.
- `pnpm audit --prod --audit-level high`: no known vulnerabilities.
- `./deploy/pin-images.sh --check`: all base/compose images digest-pinned.
- All six `docker compose config` combinations: valid.
- `./e2e.sh`: 31 passed, 0 failed, 25 project-gated skips (same as the
  documented desktop/mobile matrix).
- `docker build --build-arg GIT_SHA=validation-sha -f Dockerfile.app`: built;
  image labels reported revision `validation-sha` and title `Morrow`.
- Candidate smoke command from `deploy/upgrade.sh` on a throwaway tmpfs volume:
  `/healthz` and `/api/setup/status` passed. The full `upgrade.sh` path,
  including cutover and revision inspection against a running Compose stack,
  was not executed because the audit workspace must not touch the live
  deployment.
- `./scripts/release-gate.sh` itself was not run end to end because the
  remediation changes were uncommitted during verification and the host has
  Node 24. Its individual gates and failure paths were checked; commit the
  changes and run it on Node 22 before tagging.
