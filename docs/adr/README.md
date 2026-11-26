# Architecture Decision Records (ADRs)

These five decisions are locked for the v5.1 remediation sequence. They were
accepted in Phase 0 and are the contracts Phase 1–5 must preserve unless a new
ADR explicitly supersedes one.

| ADR | Decision | Status |
|---|---|---|
| [ADR-01](ADR-01-hermes-v1-tenancy.md) | Hermes v1 is owner-only; per-user AI is deferred | Accepted |
| [ADR-02](ADR-02-remove-in-app-chat.md) | Remove the in-app chat UI; add a proposal inbox | Accepted |
| [ADR-03](ADR-03-caldav-slugs.md) | Add `lists.caldav_slug`, keep `lists.id` | Accepted |
| [ADR-04](ADR-04-backup-cap.md) | Keep the 25 MiB default and warn on unsafe caps | Accepted |
| [ADR-05](ADR-05-hermes-security.md) | Reactive Hermes, strict profile, Morrow MCP only | Accepted |

Baseline: commit `767b44b`, v0.3.0, 856 tests. See
`docs/PHASE-0-BASELINE.md` for the measurements that inform these decisions.
