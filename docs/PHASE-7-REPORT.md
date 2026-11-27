# Phase 7 — Age-encrypted restore drill

- **Plan:** roadmap P1 #1 (release-gate drills)
- **Base:** `4216a37` (Phase 6)
- **Gate:** encrypted export → mutate → restore proven on a fresh database
- **Verification:** `pnpm drill:restore` — 20/20 checks

## Why this phase

The roadmap listed an age-encrypted restore drill as an open manual gate. The
crypto and import parsing already had unit coverage, but nothing exercised the
real running server end to end: nightly export, `.json.age` upload, decryption,
tamper rejection, apply, pre-restore snapshot, and session invalidation.

## What shipped

`scripts/restore-drill.mjs` (also `pnpm drill:restore`) starts a throwaway
server on a free loopback port with:

- a fresh temp SQLite database, `SECRETS_DIR`, `BACKUP_DIR`, and
  `ATTACHMENTS_DIR`;
- a generated X25519 age identity written to
  `SECRETS_DIR/backup_age_identity` (mode `0600`);
- `BACKUP_AGE_RECIPIENT` set to the matching recipient and `MCP_ENABLED=false`.

It seeds a list and two tasks, takes a nightly backup, then proves:

1. the run name ends in `.json.age` and the file starts with
   `age-encryption.org/v1`;
2. an encrypted dry-run import decrypts and counts both tasks;
3. a flipped ciphertext byte fails with `400 invalid_backup`;
4. removing the identity fails closed with a `BACKUP_AGE_IDENTITY` detail;
5. a completed task is rolled back to `open` by applying the backup;
6. the response includes a pre-restore snapshot that exists on disk and in
   `/api/backup/runs`;
7. the pre-restore session is revoked (`401`), and a fresh login sees the
   restored tasks.

The script exits non-zero and keeps its temp directory on failure; on success
it removes the temp directory. It requires `pnpm build` and no Docker, network,
or `age` CLI.

## Evidence

```text
$ pnpm drill:restore
PASS setup creates the owner — got 201
PASS seed list — got 201
PASS seed untouched task — got 201
PASS seed mutated task — got 201
PASS nightly backup is age-encrypted — morrow-20261127T050850155Z-fb1af3.json.age
PASS backup file has an age header
PASS encrypted dry-run decrypts and matches counts — got 200 tasks=2
PASS tampered ciphertext is rejected — got 400 code=invalid_backup
PASS missing identity fails closed by name — got 400
PASS mutate after export — got 200 rev=1
PASS mutated task is done
PASS encrypted restore applies — got 200
PASS restore wrote a pre-restore snapshot — morrow-20261127T050850657Z-124d81.json.age
PASS pre-restore snapshot exists on disk
PASS restore revokes the previous session — got 401
PASS post-restore bootstrap
PASS untouched task survived
PASS mutated task was rolled back to open — open
PASS encrypted run is in the ledger
PASS pre-restore run is in the ledger
SUMMARY pass=20 fail=0
```

## CI hardening

The same change pins the three CI actions to reviewed commit SHAs
(`actions/checkout`, `pnpm/action-setup`, `actions/setup-node`) and adds
`pnpm drill:restore` to the validate job, so the encrypted restore gate runs on
every push instead of only when an operator remembers it.

## Limits

- Same-host drill: it proves the application restore path, not copying the
  database, secrets, and attachments to new hardware.
- The identity is generated in the temp directory; key custody and off-host
  storage are operator procedures, not tested here.
- Real-device Web Push at scale and physical CalDAV client interop remain open
  manual gates.
- PDF/attachment bytes remain outside the JSON backup, as documented.

## Documentation

README (release gate and backup steps), `docs/RUNBOOK.md` (drill section),
`docs/ROADMAP.md` (state and P1 wording), and the `pnpm drill:restore` script
entry were updated with the new evidence.
