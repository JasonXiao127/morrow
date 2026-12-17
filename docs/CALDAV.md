# CalDAV VTODO support

Morrow exposes one CalDAV VTODO collection per list at
`/caldav/calendars/<list-id>/`, plus a virtual `/caldav/calendars/inbox/`
collection. The pre-existing `/api/calendar.ics` VEVENT feed stays separate and
read-only. `/caldav/calendars/morrow/` remains reachable as a legacy
all-tasks alias for clients subscribed before per-list collections, but it is
not advertised in discovery. This document records what the implementation
actually supports so client behaviour is predictable.

## Authentication

- Basic auth with username `owner` (or an empty username) and a token created
  with `kind: "caldav"`.
- `CALDAV_TOKEN` remains a deprecated headless fallback for the workspace
  owner only.
- Capture/email tokens are rejected on CalDAV routes.
- `?token=` query auth exists only on the `.ics` subscription feeds
  (`/api/calendar.ics`, `/api/tasks.ics`); DAV routes under `/caldav/*` are
  Basic-only and the `401` challenge there does not suggest `?token=`.

## Data model

| Column | Purpose |
| --- | --- |
| `tasks.ical_uid` | Stable client UID. Null falls back to `<task id>@morrow`. |
| `tasks.caldav_href` | Client-chosen relative resource path. Null falls back to `<task id>.ics`. |

Both identities are unique **per collection**, not globally: the list id for
listed tasks, or the user id for unlisted/inbox tasks. Soft-deleting a task
releases its UID/href for reuse. The migration 0007 backfill is deterministic
(`<id>@morrow`, `<id>.ics`); migration 0010 swaps to per-collection indexes and
deterministically repairs any pre-existing shared-list duplicates. The same
UID may therefore exist in two different lists of one account without a
conflict. The legacy all-tasks `morrow` alias still has a single flat href
namespace across the user's lists. It is read-only: `PUT`, `DELETE`, `MOVE`
and `PROPPATCH` return `403 legacy_collection_read_only`, while
`GET`/`PROPFIND`/`REPORT` remain available for older subscribers. A duplicate
href read through the alias may resolve to any matching row, so use per-list
collections for unambiguous addresses.

## Supported VTODO surface

### Serializer (`GET`, `calendar-multiget`, `calendar-query`)

- Exactly one `VTODO` inside `VCALENDAR`; no `METHOD` on a calendar object
  resource.
- `UID`, `DTSTAMP`, `CREATED`, `LAST-MODIFIED`, `SUMMARY`, `DESCRIPTION`.
- `DUE;VALUE=DATE:YYYYMMDD` for all-day tasks and `DUE:<UTC>` for timed tasks.
  No synthetic `DTEND`.
- `DTSTART` only when a real start/recurrence anchor exists. A simple due-only
  task omits it.
- `STATUS`: `NEEDS-ACTION` (open), `COMPLETED` + `COMPLETED:<UTC>` (done),
  `CANCELLED`.
- `PRIORITY` mapping, both directions (the reverse map is deliberately
  lossy — several iCalendar values collapse into one Morrow bucket):
  Morrow → iCalendar is `0→0`, `1→9`, `2→5`, `3→3`, `4→1`;
  iCalendar → Morrow is `0→0`, `1–2→4` (highest), `3–4→3`, `5→2`, `6–9→1` (lowest).
- `CATEGORIES` from the user's tags, sorted and escaped.
- `SEQUENCE` is the client's change counter, stored separately in
  `tasks.ical_sequence` / `task_recurrence_exceptions.ical_sequence` (starting
  at 0). It is independent of the server `rev` (the ETag revision) and acts as
  a floor on CalDAV `PUT`: a lower incoming `SEQUENCE` than the stored one is
  stale and rejected with `412` (no mutation); an equal value applies
  regardless of content (many clients never increment); a higher value is
  stored. The stored sequence is `max(stored, incoming)` and never decreases;
  an omitted `SEQUENCE` leaves the stored floor unchanged. (The `.ics` file
  import route keeps its own equal-SEQUENCE fingerprint/conflict reporting —
  see "ICS file import" below.)
- `RRULE` is emitted when present (the base rule, `COUNT`, or date `UNTIL`).
- `VALARM` with `ACTION:DISPLAY` and a relative `TRIGGER` from
  `remind_offset_minutes`. If only an absolute reminder instant exists, an
  absolute `TRIGGER;VALUE=DATE-TIME:<UTC>` is emitted.
- Timed values with a real IANA timezone are emitted as `TZID=<zone>` plus a
  matching `VTIMEZONE` block; UTC tasks stay byte-compatible as `Z`. The parser
  accepts UTC, floating values (interpreted as UTC), and IANA `TZID` wall
  times (resolved to the correct UTC instant).

### Parser (`PUT`)

- `VCALENDAR` + exactly one `VTODO`; `VEVENT` is rejected with
  `403` and `<cal:supported-calendar-component/>`.
- `UID`, `SUMMARY`, `DESCRIPTION`, `DUE`, `DTSTART`, `STATUS`, `COMPLETED`,
  `PRIORITY`, `CATEGORIES`, `SEQUENCE`, `RRULE`, and `VALARM`.
  `STATUS:IN-PROCESS` and other non-terminal values map to Morrow `open`.
- Relative (`-PT30M`, `P1D`, …) and absolute (`VALUE=DATE-TIME`) alarm triggers.
  When a VTODO carries several `VALARM`s, only the earliest trigger is kept
  as the task reminder (absolute triggers compare by instant, relative ones
  by due+offset) and the others are dropped, since Morrow stores one
  reminder per task.
- `DUE` + `DURATION` together is rejected (`400`); `DTSTART` + `DURATION`
  without `DUE` computes the deadline from the start.
- An `RRULE` that the recurrence engine cannot parse is rejected (`400`).
- Missing `UID` on create is rejected (`400`).
- Duplicate UID in the same user's collection returns `409` with the existing
  href in `Location` and `<cal:no-uid-conflict>`.
- A client UID is preserved on every update; Morrow never replaces it with
  `<id>@morrow`.
- `VTIMEZONE` blocks are skipped, so their `DTSTART` cannot overwrite the
  task's `DTSTART`.
- Folded lines, UTF-8 text, escaped commas/semicolons/newlines, and multiple
  `CATEGORIES` lines are handled.
- `CATEGORIES` replace only the authenticated user's tag links for that task,
  preserving a co-owner's labels on a shared list. More than 20 categories
  are truncated to the first 20 (after trim + case-insensitive dedupe)
  instead of rejecting the whole PUT.
- Accepted `Content-Type`s are `text/calendar`, `application/calendar`,
  `application/calendar+xml`, `text/xml`, and `application/xml`. A PUT with
  no `Content-Type` is accepted when the body starts with `BEGIN:VCALENDAR`
  (sniffed); any other media type is `415` with an empty body.
- **PUT is a full replacement of the client-owned fields.** Omitting
  `DESCRIPTION` clears the notes, omitting `CATEGORIES` clears the user's
  tags, omitting `PRIORITY` resets it to `0` (none), and omitting `VALARM`
  clears the stored reminder; `DUE`/`RRULE` are likewise cleared when
  absent. An omitted `STATUS` maps to `NEEDS-ACTION`/open exactly as on
  create, so a PUT that drops `STATUS` intentionally reopens a completed
  task — clients that manage a completed item must keep sending
  `STATUS:COMPLETED`. Server-managed state is preserved: `UID`, href, the
  `DTSTART` anchor rules, the `SEQUENCE` floor (above), and the server
  `DTSTAMP`/`CREATED` stamps. Recurrence-override (`RECURRENCE-ID`)
  resources keep their existing semantics: their patch fields merge as
  before, and `EXDATE` reconciliation is unchanged.
- Interop migration note: `PUT` is a full replacement and `SEQUENCE` is a
  never-decreasing floor, so partial-PUT or stale-`SEQUENCE` clients must
  send complete representations (never a lower `SEQUENCE`) or omitted
  fields are cleared and a stale `SEQUENCE` is rejected `412`.

### Hrefs and writes

- Client-chosen relative paths are accepted (not only UUIDs), including nested
  safe paths. Traversal, control characters, and over-long paths are rejected.
- Legacy `<uuid>.ics` PUTs still create that UUID task id.
- `PUT` creates by UID (`201`) or updates the href (`204`).
  - href exists but UID differs → `409`.
  - UID exists under another href → `409` with the existing href.
- `DELETE` is a soft delete (`204`); a later `GET` is `404`.
- A top-level `GET` returns only that resource. Collection `GET` is not a
  bulk download; use the feeds or REPORT.

### ETags and conditional writes

- ETag is a strong SHA-1 of the exact VTODO representation (including tags and
  alarms), so tag-only or alarm changes invalidate it even when `rev` does not
  move.
- `If-Match` is enforced on PUT/DELETE and on MOVE when supplied: wildcard or
  opaque tag matching, stale/missing resource → `412` with no mutation.
- `If-None-Match: *` is enforced on create: an existing resource → `412`.
- PUT/GET/PROPFIND/REPORT return a fresh `ETag`.
- GET with a matching `If-None-Match` returns `304`.
- CalDAV uses its own opaque ETag parser; the REST `"rev-N"` parser is not
  reused. Collection-level `MKCALENDAR`, `PROPPATCH`, and collection `DELETE`
  do not expose a resource ETag, so clients should not send `If-Match` on
  those operations.

### Discovery and reports

- `GET`, `HEAD`, and `PROPFIND` on `/.well-known/caldav` redirect (`301`) to
  `/caldav/`, the RFC 6764 discovery path.
- `HEAD` mirrors `GET`: on a resource it returns `200` with the representation's
  `ETag`/`Content-Type`/`Content-Length` and an empty body (and `304` on a
  matching `If-None-Match`); on a collection, principal, or calendar-home root
  it returns the same `405` as `GET` there, with an `Allow` header and an
  empty body. The `/caldav/` root emits exactly one `displayname`
  (`Morrow CalDAV`).
- Unsupported DAV methods on `/caldav/*` — `COPY`, `LOCK`, `UNLOCK`, `MKCOL`,
  and `POST`/`PATCH` — return `501` with an empty body and the `DAV` header,
  instead of a REST-shaped error. (`PUT` to a collection remains `405`.)
- A `Depth` header that is absent is treated as `0` (the target alone). Any
  non-zero value (`1` or `infinity`) adds the target's direct children:
  collections list their resources, and the calendar home lists its
  collections. `infinity` is not recursive beyond that one level.
- `supported-calendar-component-set` advertises only `VTODO`.
- `supported-report-set` advertises `calendar-query`, `calendar-multiget`, and
  `sync-collection`.
- Resource PROPFIND returns `getetag`, `getcontenttype`, and `resourcetype`.
- `calendar-multiget` returns exactly the requested hrefs and a
  `HTTP/1.1 404 Not Found` response for missing resources.
- `calendar-query` supports the `VCALENDAR` → `VTODO` component filter and a
  `<time-range>` filter on the VTODO component. Time-range matching uses the
  resource's stored interval `[DTSTART, DUE)`: `DATE` values are midnight-UTC
  boundaries (the `DUE` date is the exclusive end), a missing `DUE` collapses
  to the point at `DTSTART`, and either query bound may be omitted (open).
  The range is `[start, end)` — start inclusive, end exclusive — so an
  interval ending exactly at `start` or starting exactly at `end` does not
  match, while a straddling interval does. Recurring series **are** expanded
  into occurrences for this filter (`generateOccurrences`): each occurrence
  is tested as `[occurrence start, start + duration)`, where the duration is
  the base `DUE − DTSTART` span (an all-day `DATE` occurrence with no distinct
  `DUE` spans its day). `EXDATE`-sourced cancellations and instances replaced
  by a `RECURRENCE-ID` override resource in the collection are excluded from
  the base series' expansion. A base-inherited (not timing-patched)
  `RECURRENCE-ID` exception matches on its `RECURRENCE-ID` slot
  (`[RECURRENCE-ID, RECURRENCE-ID + duration)`), while a timing-patched
  override matches on its own `DTSTART`/`DUE`. Expansion is bounded per task
  per query (minimum 100, maximum 1000 generated occurrences — the floor
  rises with the number of exclusions), so a match beyond that bound can be
  missed. An unparseable `start`/`end` bound, or an inverted/empty range
  (`end` not after `start`), is `400` with `valid-calendar-query`; absent
  bounds stay open. `VEVENT` component filters return `403` with
  `<cal:supported-calendar-component/>`. `prop-filter`, `param-filter`,
  `text-match`, and `is-not-defined` are **not** supported and return `403`
  with `<cal:supported-filter/>`.
- A `REPORT` body that is not well-formed XML returns `400` with an empty
  body; the `403` preconditions above (and `supported-report` for a
  well-formed but unknown report) are reserved for well-formed requests.
- `<cs:getctag>` is derived from the CalDAV change journal
  (`ctag-<epoch>-<seq>`), so every journaled task/tag change moves it. It is
  no longer the constant `"morrow"`.

### Feeds

- `GET /api/calendar.ics?token=…` keeps the existing VEVENT feed shape
  (`METHOD:PUBLISH`, synthetic `DTEND`, no VTODO).
- `GET /api/tasks.ics?token=…` is a separate multi-task VTODO feed for task
  subscribers.

## Client interop notes

The automated suite, `scripts/caldav-smoke.mjs`, and the isolated real-server
Radicale interop check (`pnpm verify:caldav`, `scripts/caldav-radicale-interop.mjs`)
cover the server surface and protocol-level interop. They do not prove a
physical client: use the manual, evidence-recording
[`CALDAV-INTEROP.md`](CALDAV-INTEROP.md) runbook before claiming compatibility.
The physical-client matrix there remains **NOT RUN**.

- **Thunderbird Tasks** is expected to work with the VTODO object shape and
  relative alarms. Live-client testing is still pending; the automated suite
  covers the object shape, ETags, and reports. It may send `TZID=` for
  local-time values; known IANA zones are resolved to UTC on import, and
  unknown zones are rejected with `400` rather than guessed.
- **DAVx5 / Tasks.org** is expected to discover the collection and round-trip
  `SUMMARY`, `DESCRIPTION`, `DUE`, `STATUS`, `PRIORITY`, `CATEGORIES`, and
  alarms. This has not yet been exercised against a physical device, so treat
  it as the next release-gate check rather than a verified claim. Fields
  outside the list above are ignored on import (for example
  `PERCENT-COMPLETE`, `RELATED-TO`, custom `X-` properties).
- Floating date-times are accepted and interpreted as UTC. `TZID=UTC` is
  accepted; any known IANA `TZID` is resolved using its zone rules. Unknown
  zones are rejected with a clear `400`.
- `sync-collection` is supported per collection with `sync-level` 1 (and
  `infinite`). Send an empty `<d:sync-token>` for the initial full sync; later
  requests return only resources changed since the token, plus `404` tombstones
  for deleted resources. An expired or unknown token returns `403
  valid-sync-token`, so the client should full-sync. A token is scoped to its
  collection; using it on another collection returns `403`. A live restore
  rotates the token epoch, invalidating every pre-restore token. `getctag` is
  derived from the same change journal per collection. Task, tag-link, and
  tag-name changes are journaled by SQLite triggers, so
  scheduler/undo/import writes are covered too.
- Each non-inbox Morrow list appears as its own collection with the list name
  and colour. The Inbox is a virtual collection for unlisted/inbox tasks. The
  legacy `morrow` collection is not advertised; it remains as an all-tasks
  compatibility alias.
- Collection management is supported: `MKCALENDAR` creates a list (the
  requested path segment becomes the list slug), `PROPPATCH` updates
  `displayname`/`calendar-color`, and collection `DELETE` soft-deletes the list
  and moves its tasks to Inbox. Only the list owner may rename or delete it.
  A non-empty `MKCALENDAR` body that is not well-formed XML is rejected with
  `400` (no list is created) instead of falling back to the slug as the name.
  Collection `DELETE` refuses with `409`
  (`<d:no-uid-conflict/>`, no deletion) when moving a member task to the Inbox
  would collide with a live UID/href already there, so the duplicate can be
  resolved first. Colours are emitted in the Apple iCalendar namespace as
  `<ical:calendar-color>` (namespace declared on the multistatus root).
- `MOVE` moves a base series between list and Inbox collections, updates its
  href, and journals the old-list tombstone plus the new-list update for the
  base and each live recurrence exception. The legacy all-tasks `morrow` alias
  cannot be a MOVE source or destination. An existing destination resource
  returns `412`; a destination UID or exception-href conflict returns `409`.
  Only the task creator may move a shared-list task; moving a single
  `RECURRENCE-ID` resource is rejected because its collection follows the
  base series.
- Shared lists appear to members who have a `list_members` row. Members can
  read and write tasks in the shared collection according to list access; an
  owner-only list returns `404` to a member. Changes made by one member in a
  shared list are visible to the other members through the same collection and
  sync token. A shared list is advertised under its list UUID, not its owner's
  CalDAV slug: slugs are per-user (ADR-03), so a member's own `/work/` must not
  shadow the owner's shared collection. The viewer's own slug keeps winning.
- Per-occurrence overrides are represented as separate resources with the same
  UID and a `RECURRENCE-ID`. `EXDATE` becomes a cancelled exception resource;
  the base resource emits `EXDATE` for those cancellations, and removing the
  line in a full-resource PUT soft-deletes the synthetic exception and reopens
  the occurrence. `RANGE=THISANDFUTURE` is rejected. Completed/cancelled
  exceptions suppress the scheduler reminder for that occurrence, cancel any
  pending/retry delivery already queued for it (the ledger keeps a `skipped`
  row), and are recorded as `task.recurrence_exception` activity. The scheduler
  rechecks the exception after claiming a reminder, so a cancellation written
  while a push is queued still prevents the send. EXDATE-created cancellations
  cancel queued reminders the same way. An open override still uses the base
  reminder timing: moving only an occurrence's due time does not move its
  reminder. This is a documented experimental limitation of the current
  recurrence implementation, not a promised behavior.
- Attachments are exposed read-only as `ATTACH;FMTTYPE=…;FILENAME=…:
  /caldav/attachments/<id>`; the download route accepts the same CalDAV
  credential and re-checks task access. Uploads remain in the REST attachment
  API, and RFC 8607 managed attachments are deferred. Attachment bytes stay
  outside JSON backups.
- Backup schema 3 includes recurrence-exception rows; attachment metadata and
  bytes remain excluded from JSON backups.

### ICS file import

`POST /api/import/ics` accepts a raw `text/calendar` body (optional
`?listId=…`) or JSON `{ ics, listId? }`. The target must be an accessible list
or the Inbox. It imports VTODO objects and accepts VEVENT objects by mapping
their start/end to a task due date; it never emits VEVENT for a task.

- Foreign UIDs are adopted into `ical_uid`; a missing UID gets a native one.
- `SEQUENCE` orders versions in file import (a separate rule from the CalDAV
  PUT floor above): a higher sequence updates (as a full replacement of the
  client-owned fields, like a PUT), an equal sequence with identical
  normalized content is idempotent, an equal sequence with different content
  is reported as a conflict instead of creating a duplicate, and a lower
  sequence is reported stale and left unchanged.
- Per-object failures are reported and the valid objects still import.
- The file is capped at 1 MiB and 1000 components; lines and descriptions are
  bounded. `ATTACH` is ignored (no server-side fetch or SSRF) and HTML from
  `X-ALT-DESC` is stripped before use.
- Components carrying `RECURRENCE-ID` or `EXDATE` fail individually with
  `recurrence_unsupported`; the valid objects still import. This avoids
  silently collapsing a series and its exceptions into one base task. Use a
  CalDAV client for recurrence overrides/exclusions.

## Remaining phases (explicitly out of scope)

- `RANGE=THISANDFUTURE` recurrence changes.
- Per-occurrence reminder timing for open overrides; the base time remains the
  reminder anchor.
- Uploading/managed attachments over CalDAV (RFC 8607) and attachment bytes in
  JSON backups.
- A real-client interoperability matrix (Thunderbird/DAVx5/Tasks.org); the
  automated suite and the Radicale interop check (`pnpm verify:caldav`) cover
  the protocol surface and protocol-level real-server interop but not physical
  devices. Run the manual checklist in [`CALDAV-INTEROP.md`](CALDAV-INTEROP.md);
  its rows are deliberately marked NOT RUN until a real client pass is recorded.

## Tests

- `apps/server/test/caldav-vtodo.test.ts` — golden serializer fixtures,
  component-aware parser, TZID/VTIMEZONE, folded/unicode, ETag parsing.
- `apps/server/test/caldav.test.ts` — href/UID round-trips, conditional
  writes, per-list collections, collection create/rename/delete, shared-list
  access, task MOVE, PROPFIND, multiget/query, sync-collection
  tokens/tombstones, dynamic ctag, TZID/VTIMEZONE, recurrence exceptions,
  attachments, and feed separation.
- `apps/server/test/ics-import.test.ts` — multi-component import, UID/SEQUENCE
  idempotency/conflicts, VEVENT mapping, partial failures, and hostile input.
- `apps/server/test/vtimezone.test.ts` — VTIMEZONE offsets/DST, TZID
  serialization, gap/fold behavior, and recurring wall-time preservation.
- `packages/db/test/schema.test.ts` — migrations, per-collection uniqueness,
  exception storage, and the deterministic 0007/0010 backfills.
- `scripts/caldav-smoke.mjs` — dependency-free HTTP pre-flight for a running
  instance (discovery, VTODO PUT/GET/conditional update, reports, sync token,
  delete). It does not replace the physical-client runbook.
- `scripts/caldav-radicale-interop.mjs` (root script `pnpm verify:caldav`) —
  repeatable protocol-level interop against a digest-pinned Radicale container
  plus an isolated temporary Morrow server (discovery; Morrow → Radicale
  exact-representation all-day and timed `TZID`/`VTIMEZONE` VTODO PUT/GET
  verification; Radicale-origin UTC timed VTODO imported into Morrow with
  calendar-query time-range; ETag conditionals on both servers;
  calendar-query REPORT; DELETE/404 on both). `apps/server/test/caldav-radicale-interop.test.ts`
  guards the script contract; it still does not replace the physical-client
  runbook.


## Write parity

CalDAV `PUT`, `DELETE`, and `MOVE` now go through the same task mutation
service as REST: one `activity` row (`actor: caldav`), one post-commit SSE
event, and the same delivery-cancellation policy. A reschedule/delete cancels
all queued reminders; a move only skips recipients who lost access. A repeated
`STATUS:COMPLETED` PUT is idempotent on the occurrence/completed timestamp and
advances a recurring series once per completed occurrence (a newer `COMPLETED`
timestamp on the master resource advances the stored next occurrence). A
terminal `RECURRENCE-ID` override also cancels queued deliveries for that
exact occurrence and writes a `task.recurrence_exception` activity row, so the
cancellation is visible to activity/SSE readers; removing an EXDATE or
reopening/deleting a terminal override revives those skipped cancellation
rows for the reopened occurrence. A `TZID`-less update preserves the stored
task timezone rather than replacing it with the viewer's zone.
