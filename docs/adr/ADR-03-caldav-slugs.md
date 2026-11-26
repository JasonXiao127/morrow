# ADR-03: Per-user CalDAV slugs in `lists.caldav_slug`

- **Status:** Accepted (locked for v5.1)
- **Date:** 2026-11-26
- **Supersedes:** the implicit use of `lists.id` as the CalDAV collection key

## Context

CalDAV collection paths are `/caldav/calendars/<key>/`. Today the key is the
list id. Legacy/imported lists may carry a human-readable non-UUID id, so the
same key can exist for two accounts. Collection lookup is scoped by the
authenticated user, but the path itself is a cross-account slug oracle: a
member can probe whether another account owns `work` by observing path/redirect
behavior, and two accounts cannot both create `work`.

Rewriting `lists.id` to UUIDs would touch foreign keys, backup identities,
CalDAV hrefs, and offline clients. That is too large for this fix.

## Decision

Add a nullable `lists.caldav_slug` column and a partial unique index:

```sql
ALTER TABLE lists ADD COLUMN caldav_slug TEXT;

CREATE UNIQUE INDEX lists_user_caldav_slug_unique
  ON lists (user_id, caldav_slug)
  WHERE caldav_slug IS NOT NULL AND deleted_at IS NULL;
```

Rules:

1. Keep `lists.id` untouched. Existing foreign keys, backups, and API ids stay
   stable.
2. Backfill every existing non-UUID `lists.id` into `caldav_slug` so existing
   CalDAV URLs keep resolving.
3. New `MKCALENDAR` collections get a UUIDv7 `lists.id` **and** a
   `caldav_slug`.
4. Collection lookup is scoped per user: `(user_id, caldav_slug)` first, then
   the legacy `lists.id` alias while it exists.
5. Backups carry `caldav_slug`. An old backup without the column imports
   cleanly and is backfilled; a new backup round-trips the slug.

## Consequences

- Two accounts can both have `work`; neither can observe the other's slug.
- Existing legacy URLs continue to work because the legacy id is also
  accepted as an alias.
- A slug rename is a deliberate list operation, not an id rewrite. Keep
  `lists.id` immutable.
- The migration is forward-only and idempotent. Add it as a new ordered file;
  never edit an applied migration.

## Verification

- Owner and member both `MKCALENDAR /caldav/calendars/work/` → both `201`,
  isolated collections.
- Existing slug-backed list preserves `lists.id` and its URL.
- Old backup missing `caldav_slug` imports cleanly; new backup round-trips it.
- Unique-index migration test with duplicate legacy slugs.
- Owner/member access matrix for PROPFIND, REPORT, PUT, MOVE, and DELETE.
