# ADR-04: Keep the 25 MiB backup cap and warn on unsafe caps

- **Status:** Accepted (locked for v5.1); amended — current default is 128 MiB
- **Date:** 2026-11-26
- **Supersedes:** none

> **Amendment (current state):** the default cap was later raised to **128 MiB**
> (`BACKUP_MAX_MB`, range 1–512) with `BACKUP_MAX_NODES` default 2,500,000 so a
> stock install can restore roughly 50,000 tasks. The boot warning now triggers
> above 4% of container memory; single-parse exact-byte SHA-256/HMAC
> verification, fail-closed checks, and the operator's responsibility to
> measure RSS remain unchanged. The Phase 0 decision text below is kept as the
> historical rationale for the warning and non-streaming constraint.

## Context

`POST /api/backup/import?dryRun=1` verifies a JSON backup by:

1. reading the multipart file into memory (`part.toBuffer()`);
2. UTF-8 decoding and `JSON.parse` with depth/node/string caps;
3. re-serializing the canonical document and comparing exact bytes;
4. checking SHA-256 and, when configured, HMAC.

The default cap is 25 MiB. Phase 0 measured the current implementation on a
fresh process:

| Payload | Dry-run p95 | Peak RSS (VmHWM) |
|---|---:|---:|
| 25 MiB | 0.34 s | 506 MiB |
| 128 MiB | 1.60 s | 1,694 MiB |

The app container is limited to `mem_limit: 1g`. A 128 MiB import therefore
exceeds the container limit even though `BACKUP_MAX_MB` accepts up to 128.
Calling the path "streaming" would be false: the file is buffered and the
canonical comparison makes additional whole-document copies.

## Decision

1. Keep the default cap at **25 MiB** (`BACKUP_MAX_BYTES`).
2. Preserve single-parse verification with canonical-byte SHA-256/HMAC checks.
   Do not replace exact-byte verification with a streaming hash-only path in
   this release.
3. At boot, warn when `BACKUP_MAX_MB` exceeds a safe ratio of the container's
   memory limit:
   - read `/sys/fs/cgroup/memory.max` (cgroup v2) or
     `/sys/fs/cgroup/memory/memory.limit_in_bytes` (v1);
   - fall back to `os.totalmem()`;
   - warn when the configured cap is above the safe ratio (start with 1/8 of
     the limit, and never claim the import is streaming).
4. Do not advertise a 128 MiB cap as safe on a 1 GiB container. Raising
   `BACKUP_MAX_MB` is an operator decision with a measured RSS cost.

## Locked contract

- 25 MiB remains the documented default in `.env.example` and `docs/SECURITY.md`.
- The verifier performs exactly one `JSON.parse` per upload.
- A 1-byte tamper, deep JSON, missing HMAC (when a key is configured), and
  non-canonical bytes fail closed.
- The boot warning is advisory, not a silent cap change.
- The import route still returns `413 backup_too_large` above the configured
  cap.

## Consequences

- Default deployments cannot import a backup that would exceed the 1 GiB
  container budget by construction.
- Operators who raise the cap get an explicit warning and a measured risk
  number, not a false streaming claim.
- Phase 1B may add the cgroup check and collapse the duplicate parse; it must
  not change the 25 MiB default.

## Verification

- Spy test asserts one `JSON.parse` per upload.
- Tamper/deep-JSON/missing-HMAC tests stay green.
- Boot-warning test with a fake cgroup memory limit and `BACKUP_MAX_MB`.
- 25 MiB dry run remains under the 1 GiB container budget.
