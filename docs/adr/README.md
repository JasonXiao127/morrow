# Architecture Decision Records (ADRs)

These decisions frame the v5.1 remediation sequence and its follow-ups.
ADR-01–05 were accepted in Phase 0; ADR-06 is the later opt-in per-user
tenancy follow-up. They govern later work unless a new ADR explicitly
supersedes or amends one.

| ADR | Decision | Status |
|---|---|---|
| [ADR-01](ADR-01-hermes-v1-tenancy.md) | Hermes v1 is owner-only; per-user AI is deferred | Accepted; amended by ADR-06 (opt-in per-user mode) |
| [ADR-02](ADR-02-remove-in-app-chat.md) | Remove the in-app chat UI; add a proposal inbox | Accepted |
| [ADR-03](ADR-03-caldav-slugs.md) | Add `lists.caldav_slug`, keep `lists.id` | Accepted |
| [ADR-04](ADR-04-backup-cap.md) | Keep the 25 MiB default and warn on unsafe caps | Accepted; amended (default cap now 128 MiB) |
| [ADR-05](ADR-05-hermes-security.md) | Reactive Hermes, strict profile, Morrow MCP only | Accepted |
| [ADR-06](ADR-06-per-user-tenancy.md) | Opt-in per-user MCP and proposal tenancy; owner-only remains the default | Accepted |

Baseline: commit `767b44b`, v0.3.0, 856 tests. See
`docs/PHASE-0-BASELINE.md` for the measurements that inform these decisions.
