/**
 * Backup import/apply data layer: scratch and direct apply, owner remap, stub
 * users, Inbox dedupe, SQLite constraint mapping, and settings secret helpers.
 */
import { randomBytes } from "node:crypto";
import { openDatabase } from "@morrow/db";
import {
  BACKUP_SETTINGS_ALLOWLIST,
  BACKUP_TABLE_ALLOWLIST,
  BackupVerificationError,
  SECRET_KEY_PATTERN,
  backupActivityTruncation,
  backupActivityWarnings,
  type BackupData,
  type BackupDocument,
  type BackupRow,
  type BackupTableKey,
  type BackupVerification,
} from "./backupFormat.js";
import { sanitizeBackupData } from "./backupValidation.js";
import {
  verifyBackupBytes,
  type VerifyBackupOptions,
} from "./backupVerification.js";
import {
  BACKUP_PHYSICAL_TABLE,
  quoteIdent,
  type BackupDb,
} from "./backupDb.js";
import { resolveHmacKey } from "./backupPaths.js";

// ---------------------------------------------------------------------------
// Import: verify → counts (dryRun) or apply to a DB handle
// ---------------------------------------------------------------------------

export interface ImportBackupOptions extends VerifyBackupOptions {
  dryRun?: boolean;
  /** DB handle to apply into when dryRun is false (tests, temp-DB flow). */
  db?: BackupDb;
}

/** Kept compatible with the M0 stub: verify always, apply only on demand. */
export interface ImportBackupResult {
  dryRun: boolean;
  verification: BackupVerification;
  counts: Record<BackupTableKey | "settings", number>;
  /** Signed metadata proves the export cap cut older activity rows. */
  activityTruncated: boolean;
  /** Operator-facing warnings (truncation, or unknown completeness). */
  warnings: string[];
  applied?: { tables: BackupTableKey[]; settingsKeys: number };
}

/**
 * Scratch-DB apply used by dry-run paths (`importBackup` and the HTTP
 * `POST /api/backup/import?dryRun=1` route): applying the verified document
 * to a throwaway migrated `:memory:` database exercises the same FK / CHECK
 * / UNIQUE / NOT NULL constraints (and the same integrity + foreign-key
 * checks inside `applyBackupDocument`) that the live restore would hit,
 * without touching any real handle. Constraint failures surface as
 * BackupVerificationError, which callers map to 400 `invalid_backup` — so a
 * dry-run no longer gives false assurance for constraint-doomed backups.
 *
 * The scratch database starts empty, so `applyBackupDocument` stubs the
 * referenced users there instead of remapping to a live owner; the route
 * passes the document after its own owner remap (the same shape it diffs),
 * matching what the live apply would insert. Cost is a full apply: seconds
 * on multi-thousand-task backups, with no dedicated timeout — callers gate
 * this behind auth/step-up and rate limits first.
 */
export function assertDocumentAppliesToScratchDb(document: BackupDocument): void {
  const scratch = openDatabase({ path: ":memory:" });
  try {
    applyBackupDocument(scratch.sqlite as unknown as BackupDb, document);
  } finally {
    scratch.close();
  }
}

/**
 * Verify an upload. `dryRun` (default true) returns counts only after a
 * scratch-DB apply check — the caller's DB is never touched.
 * `dryRun: false` requires `options.db` and replaces
 * that handle's allowlisted tables in one transaction (with
 * integrity_check + foreign_key_check inside the transaction, so a corrupt
 * payload rolls back instead of landing). Live-file swap, pre-restore
 * backup, and session revocation live in restore.ts.
 */
export async function importBackup(
  input: string | Uint8Array,
  options: ImportBackupOptions = {},
): Promise<ImportBackupResult> {
  const hmacKey = options.hmacKey ?? resolveHmacKey() ?? undefined;
  const verification = verifyBackupBytes(input, { ...options, hmacKey });
  if (!verification.ok || !verification.document) {
    throw new BackupVerificationError(verification.errors);
  }
  const document = verification.document;
  const counts: Record<BackupTableKey | "settings", number> = {
    lists: document.data.lists.length,
    listMembers: (document.data.listMembers ?? []).length,
    tags: (document.data.tags ?? []).length,
    dailyNotes: (document.data.dailyNotes ?? []).length,
    tasks: document.data.tasks.length,
    taskTags: (document.data.taskTags ?? []).length,
    subtasks: (document.data.subtasks ?? []).length,
    taskCompletions: document.data.taskCompletions.length,
    taskRecurrenceExceptions: (
      document.data.taskRecurrenceExceptions ?? []
    ).length,
    settings: Object.keys(document.data.settings).length,
    conversations: (document.data.conversations ?? []).length,
    activity: document.data.activity.length,
  };
  const activityTruncated = backupActivityTruncation(document).truncated;
  const warnings = backupActivityWarnings(document);
  if (options.dryRun ?? true) {
    assertDocumentAppliesToScratchDb(document);
    return { dryRun: true, verification, counts, activityTruncated, warnings };
  }
  if (!options.db) {
    throw new Error(
      "importBackup with dryRun:false requires options.db; live restores go through restore.ts",
    );
  }
  applyBackupDocument(options.db, document);
  return {
    dryRun: false,
    verification,
    counts,
    activityTruncated,
    warnings,
    applied: {
      tables: [
        "lists",
        "listMembers",
        "tags",
        "dailyNotes",
        "tasks",
        "taskTags",
        "subtasks",
        "taskCompletions",
        "taskRecurrenceExceptions",
        "conversations",
        "activity",
      ],
      settingsKeys: counts.settings,
    },
  };
}

function pragmaRows(db: BackupDb, name: string): unknown[] {
  const out = db.pragma(name) as unknown;
  if (Array.isArray(out)) return out;
  return [];
}

const BACKUP_USER_REFERENCE_COLUMNS = [
  "user_id",
  "created_by",
  "updated_by",
  "actor_id",
] as const;

/**
 * Keys that carry account ids inside activity before/after snapshots: row
 * snapshots use snake_case (`user_id`), membership snapshots use `userId`.
 */
const ACTIVITY_SNAPSHOT_USER_KEYS = new Set([
  "user_id",
  "userId",
  "created_by",
  "updated_by",
  "actor_id",
]);

function collectSnapshotUserIds(
  value: unknown,
  out: Set<string>,
  keys: ReadonlySet<string> = ACTIVITY_SNAPSHOT_USER_KEYS,
): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectSnapshotUserIds(entry, out, keys);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  for (const [key, entry] of Object.entries(value)) {
    if (
      keys.has(key) &&
      typeof entry === "string" &&
      entry.length > 0 &&
      entry.length <= 64
    ) {
      out.add(entry);
    }
    collectSnapshotUserIds(entry, out, keys);
  }
}

function activitySnapshotUserIds(row: BackupRow): Set<string> {
  const ids = new Set<string>();
  for (const column of ["before_json", "after_json"] as const) {
    const raw = row[column];
    if (typeof raw !== "string" || raw.length === 0) continue;
    try {
      collectSnapshotUserIds(JSON.parse(raw), ids);
    } catch {
      // Malformed snapshot text is handled by the consumer; never guess ids.
    }
  }
  return ids;
}

function backupReferencedUserIds(data: BackupData): Set<string> {
  const ids = new Set<string>();
  for (const rows of [
    data.lists,
    data.listMembers ?? [],
    data.tags ?? [],
    data.dailyNotes ?? [],
    data.tasks,
    data.subtasks ?? [],
    data.taskRecurrenceExceptions ?? [],
    data.conversations ?? [],
    data.activity,
  ]) {
    for (const row of rows) {
      for (const column of BACKUP_USER_REFERENCE_COLUMNS) {
        const value = row[column];
        if (typeof value === "string" && value !== "") ids.add(value);
      }
    }
  }
  return ids;
}

function isInboxBackupRow(row: BackupRow): boolean {
  return row["is_inbox"] === 1 || row["is_inbox"] === true;
}

/**
 * Infer the source workspace owner from exported rows for legacy backups that
 * predate the signed `primaryOwnerId` payload field.
 *
 * Every account has an `is_inbox = 1` list, and backups serialize lists by id
 * (UUIDv7/imported ids are not guaranteed to reflect account creation order).
 * Prefer the Inbox owner with the earliest owned row evidence (lists, tasks,
 * notes, conversations) instead of whichever Inbox sorts first in the array.
 * Ties fall back to the earliest Inbox list and then owner id for determinism.
 */
function inferBackupPrimaryOwnerId(data: BackupData): string | null {
  const activeInboxRows = data.lists.filter(
    (row) => row["deleted_at"] == null && isInboxBackupRow(row),
  );
  const inboxRows = activeInboxRows.length
    ? activeInboxRows
    : data.lists.filter(isInboxBackupRow);
  const candidates = new Set<string>();
  for (const row of inboxRows) {
    if (typeof row["user_id"] === "string" && row["user_id"] !== "") {
      candidates.add(row["user_id"]);
    }
  }
  const evidenceRows = [
    ...data.lists,
    ...data.tasks,
    ...(data.dailyNotes ?? []),
    ...(data.conversations ?? []),
  ];
  const earliestByUser = new Map<string, string>();
  for (const row of evidenceRows) {
    const userId = row["user_id"];
    const createdAt = row["created_at"];
    if (
      typeof userId !== "string" ||
      userId === "" ||
      typeof createdAt !== "string" ||
      createdAt === ""
    ) {
      continue;
    }
    const current = earliestByUser.get(userId);
    if (current === undefined || createdAt < current) {
      earliestByUser.set(userId, createdAt);
    }
  }
  const inboxCreatedByUser = new Map<string, { createdAt: string; id: string }>();
  for (const row of inboxRows) {
    const userId = row["user_id"];
    if (typeof userId !== "string" || userId === "") continue;
    const createdAt =
      typeof row["created_at"] === "string" ? row["created_at"] : "";
    const id = typeof row["id"] === "string" ? row["id"] : "";
    const current = inboxCreatedByUser.get(userId);
    if (
      !current ||
      createdAt < current.createdAt ||
      (createdAt === current.createdAt && id < current.id)
    ) {
      inboxCreatedByUser.set(userId, { createdAt, id });
    }
  }
  const compareText = (left: string, right: string): number =>
    left < right ? -1 : left > right ? 1 : 0;
  const ranked = [...candidates].sort((left, right) => {
    const leftEvidence = earliestByUser.get(left);
    const rightEvidence = earliestByUser.get(right);
    if (leftEvidence !== rightEvidence) {
      if (leftEvidence === undefined) return 1;
      if (rightEvidence === undefined) return -1;
      return compareText(leftEvidence, rightEvidence);
    }
    const leftInbox = inboxCreatedByUser.get(left);
    const rightInbox = inboxCreatedByUser.get(right);
    const leftCreated = leftInbox?.createdAt ?? "";
    const rightCreated = rightInbox?.createdAt ?? "";
    if (leftCreated !== rightCreated) {
      return compareText(leftCreated, rightCreated);
    }
    const leftId = leftInbox?.id ?? left;
    const rightId = rightInbox?.id ?? right;
    if (leftId !== rightId) return compareText(leftId, rightId);
    return compareText(left, right);
  });
  if (ranked.length > 0) return ranked[0] ?? null;
  return (
    earliestOwner(data.lists) ??
    earliestOwner(data.dailyNotes ?? []) ??
    earliestOwner(data.conversations ?? []) ??
    earliestOwner(data.tasks)
  );
}

function earliestOwner(rows: readonly BackupRow[]): string | null {
  let best: BackupRow | null = null;
  for (const row of rows) {
    if (typeof row["user_id"] !== "string" || row["user_id"] === "") continue;
    if (
      best === null ||
      String(row["created_at"] ?? "") < String(best["created_at"] ?? "")
    ) {
      best = row;
    }
  }
  return best ? (best["user_id"] as string) : null;
}

/**
 * Remap account ids embedded in activity before/after snapshots (list/task
 * row snapshots and list.share/unshare membership snapshots). Only values
 * under known user-reference keys are rewritten; bytes stay untouched when no
 * id matches so ordinary backups remain unchanged.
 */
function remapActivitySnapshotJson(
  raw: unknown,
  sourceOwnerId: string,
  targetUserId: string,
): unknown {
  if (typeof raw !== "string" || raw.length === 0) return raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  let changed = false;
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const record = value as Record<string, unknown>;
    for (const [key, entry] of Object.entries(record)) {
      if (
        ACTIVITY_SNAPSHOT_USER_KEYS.has(key) &&
        entry === sourceOwnerId
      ) {
        record[key] = targetUserId;
        changed = true;
      } else {
        visit(entry);
      }
    }
  };
  visit(parsed);
  return changed ? JSON.stringify(parsed) : raw;
}

/**
 * Remap the backup's primary owner onto the live workspace owner.
 *
 * Backups carry data rows but not the `users` table. Restoring a backup from a
 * different instance into an existing workspace used to preserve the target
 * owner while inserting the source owner as an unusable `restored-…` member:
 * every restored list/task stayed owned by that stub and disappeared from the
 * signed-in owner's views. The source owner's rows are remapped here before
 * stubbing any remaining members, so a fresh-host restore keeps working while
 * a same-workspace restore stays untouched.
 */
export function remapBackupPrimaryOwner(
  db: BackupDb,
  data: BackupData,
  options: { primaryOwnerId?: string | null } = {},
): BackupData {
  const liveOwner = db
    .prepare(
      "SELECT id FROM users WHERE role = 'owner' AND deleted_at IS NULL ORDER BY created_at ASC, id ASC LIMIT 1",
    )
    .get() as { id: string } | undefined;
  if (!liveOwner) return data;

  const referenced = backupReferencedUserIds(data);
  if (referenced.size === 0 || referenced.has(liveOwner.id)) return data;

  const explicitOwnerId =
    typeof options.primaryOwnerId === "string" &&
    options.primaryOwnerId.length > 0
      ? options.primaryOwnerId
      : null;
  // Signed metadata is authoritative: when the export named an owner with no
  // exported rows, do not guess a member as the source owner and overwrite
  // her data.
  const sourceOwnerId = explicitOwnerId
    ? referenced.has(explicitOwnerId)
      ? explicitOwnerId
      : null
    : inferBackupPrimaryOwnerId(data);
  if (!sourceOwnerId || !referenced.has(sourceOwnerId)) return data;

  const remapRow = (row: BackupRow): BackupRow => {
    const next = { ...row };
    for (const column of BACKUP_USER_REFERENCE_COLUMNS) {
      if (next[column] === sourceOwnerId) next[column] = liveOwner.id;
    }
    return next;
  };
  const remapActivityRow = (row: BackupRow): BackupRow => {
    const next = remapRow(row);
    for (const column of ["before_json", "after_json"] as const) {
      if (typeof next[column] === "string") {
        next[column] = remapActivitySnapshotJson(
          next[column],
          sourceOwnerId,
          liveOwner.id,
        ) as BackupRow[string];
      }
    }
    return next;
  };
  return {
    ...data,
    lists: data.lists.map(remapRow),
    listMembers: (data.listMembers ?? []).map(remapRow),
    tags: (data.tags ?? []).map(remapRow),
    dailyNotes: (data.dailyNotes ?? []).map(remapRow),
    tasks: data.tasks.map(remapRow),
    subtasks: (data.subtasks ?? []).map(remapRow),
    taskRecurrenceExceptions: (data.taskRecurrenceExceptions ?? []).map(
      remapRow,
    ),
    conversations: (data.conversations ?? []).map(remapRow),
    activity: data.activity.map(remapActivityRow),
  };
}

/**
 * Users are excluded from backups (password hashes must never export), but
 * lists/tasks/conversations reference `users.id`. Collect every referenced
 * user id and INSERT a stub for the missing ones: unique username, an
 * UNUSABLE password hash (never valid argon2 → login impossible), timezone
 * from the backup settings. A live restore additionally sets the
 * `login_reset_required` flag (restore.ts) — the operator completes the
 * loop with `reset-password` (CLI), which is the §8 password-reset path.
 *
 * Returns the `restored-…` usernames created for additional accounts (never
 * the promoted workspace owner) so the restore response can tell the operator
 * which member accounts need a password reset.
 */
function ensureBackupUsers(
  db: BackupDb,
  data: BackupData,
  options: { primaryOwnerId?: string | null } = {},
): string[] {
  const ids = new Set<string>();
  const addUserIdRows = (rows: readonly BackupRow[] | undefined): void => {
    for (const row of rows ?? []) {
      const userId = row["user_id"];
      if (typeof userId === "string" && userId !== "") ids.add(userId);
    }
  };
  addUserIdRows(data.lists);
  addUserIdRows(data.tasks);
  addUserIdRows(data.conversations);
  addUserIdRows(data.listMembers);
  addUserIdRows(data.tags);
  addUserIdRows(data.dailyNotes);
  addUserIdRows(data.subtasks);
  // CalDAV recurrence exceptions belong to a shared list's member: without
  // their account stubbed, `foreign_key_check` fails on a fresh-DB restore.
  addUserIdRows(data.taskRecurrenceExceptions);
  // Activity rows keep the acting account in the nullable `user_id` FK even
  // after that account no longer owns any list/task rows. System/pre-0025
  // rows carry null and need no stub.
  addUserIdRows(data.activity);
  // Snapshots can be the only remaining reference to a list-sharing member
  // (for example after unshare removed the list_members row). Stub those
  // account ids too so undoing list.share/list.unshare on the restored DB can
  // satisfy the membership foreign key.
  const snapshotKeys = new Set(["user_id", "userId"]);
  for (const row of data.activity) {
    for (const column of ["before_json", "after_json"] as const) {
      const raw = row[column];
      if (typeof raw !== "string" || raw.length === 0) continue;
      try {
        collectSnapshotUserIds(JSON.parse(raw), ids, snapshotKeys);
      } catch {
        // Malformed snapshot text is validated/rejected by the undo path.
      }
    }
  }
  // On a fresh-database restore there is no live owner to remap to. Prefer
  // the export's signed primaryOwnerId; legacy backups fall back to the
  // inferred Inbox owner rather than whichever UUID happens to sort first.
  const explicitOwnerId =
    typeof options.primaryOwnerId === "string" &&
    options.primaryOwnerId.length > 0
      ? options.primaryOwnerId
      : null;
  const ownerRoleTaken = Boolean(
    db
      .prepare(
        "SELECT 1 AS found FROM users WHERE role = 'owner' AND deleted_at IS NULL",
      )
      .get(),
  );
  // Signed metadata is authoritative on a fresh restore even when the source
  // owner has no exported rows: add that id so it becomes the owner stub and
  // member rows are never promoted to workspace owner. A live restore already
  // has its owner (and remapped rows), so it must not invent a source-owner
  // stub when none of the remapped rows reference that id.
  if (explicitOwnerId && !ownerRoleTaken) ids.add(explicitOwnerId);
  if (ids.size === 0) return [];
  const settingsTz = data.settings["timezone"];
  const timezone = typeof settingsTz === "string" ? settingsTz : "UTC";
  const now = new Date().toISOString();
  const preferredOwnerId = explicitOwnerId
    ? ids.has(explicitOwnerId)
      ? explicitOwnerId
      : null
    : inferBackupPrimaryOwnerId(data);
  const preferred =
    preferredOwnerId && ids.has(preferredOwnerId) ? preferredOwnerId : null;
  const orderedIds = [...ids].sort((a, b) => {
    if (a === preferred) return -1;
    if (b === preferred) return 1;
    return a.localeCompare(b);
  });
  let ownerAssigned = ownerRoleTaken;
  const stubbedUsers: string[] = [];
  for (const id of orderedIds) {
    const shouldOwn = !ownerAssigned && (preferred ? id === preferred : true);
    const existing = db
      .prepare("SELECT id, role, deleted_at FROM users WHERE id = ?")
      .get(id) as
      | { id: string; role: string; deleted_at: string | null }
      | undefined;
    if (existing && !existing.deleted_at) {
      if (shouldOwn) {
        ownerAssigned = true;
        if (existing.role !== "owner") {
          db.prepare(
            "UPDATE users SET role = 'owner', updated_at = ?, rev = rev + 1 WHERE id = ?",
          ).run(now, id);
        }
      }
      continue;
    }
    // An existing-but-soft-deleted user is treated as absent: the rows she
    // owned would otherwise stay attached to an invisible account. She is
    // revived through the same stub path below (UPDATE instead of INSERT,
    // since the primary key already exists), becoming a `restored-…`
    // member with an unusable password that `stubbedUsers` reports.
    const reviving = Boolean(existing);
    if (shouldOwn) ownerAssigned = true;
    const usernameTaken = (name: string): boolean =>
      Boolean(
        reviving
          ? db
              .prepare(
                "SELECT 1 AS found FROM users WHERE username = ? AND id <> ?",
              )
              .get(name, id)
          : db
              .prepare("SELECT 1 AS found FROM users WHERE username = ?")
              .get(name),
      );
    const ownerNameTaken = usernameTaken("owner");
    const dashlessId = id.replaceAll("-", "");
    let username =
      shouldOwn && !ownerNameTaken
        ? "owner"
        : `restored-${dashlessId.slice(0, 8)}`;
    if (username !== "owner") {
      // `newId()` is UUIDv7: ids minted within the same ~65s timestamp
      // bucket share their first 8 hex chars, so two stubbed members can
      // derive the same `restored-<8 hex>` name and collide on
      // users.username (this made some multi-account backups unrestorable).
      // Keep the short form when it is free; extend it deterministically
      // until unique so the common single-stub name is unchanged. When
      // even the full-length name is taken, append a random 8-hex suffix
      // (bounded retries) instead of breaking with a taken name and
      // leaking a raw UNIQUE violation from the INSERT.
      let prefix = 8;
      let suffixAttempts = 0;
      while (usernameTaken(username)) {
        if (prefix < dashlessId.length) {
          prefix += 4;
          username = `restored-${dashlessId.slice(0, Math.min(prefix, dashlessId.length))}`;
        } else if (suffixAttempts < 16) {
          suffixAttempts += 1;
          username = `restored-${dashlessId}-${randomBytes(4).toString("hex")}`;
        } else {
          break;
        }
      }
    }
    const passwordHash = `UNUSABLE-RESTORED-${randomBytes(16).toString("hex")}`;
    if (reviving) {
      db.prepare(
        `UPDATE users
         SET username = ?, password_hash = ?, role = ?, timezone = ?,
             deleted_at = NULL, updated_at = ?, rev = rev + 1
         WHERE id = ?`,
      ).run(
        username,
        passwordHash,
        shouldOwn ? "owner" : "member",
        timezone,
        now,
        id,
      );
    } else {
      db.prepare(
        `INSERT INTO users
           (id, username, password_hash, role, timezone, rev, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      ).run(
        id,
        username,
        passwordHash,
        shouldOwn ? "owner" : "member",
        timezone,
        now,
        now,
      );
    }
    if (username.startsWith("restored-")) stubbedUsers.push(username);
  }
  return stubbedUsers;
}

/**
 * Dedupe active Inbox rows in a legacy backup before insertion.
 *
 * The backup format predates the one-Inbox-per-user invariant. Keep the
 * earliest active Inbox per user, reparent tasks and members, and soft-delete
 * duplicates. A member row that would collide on the keeper's composite key
 * is dropped; a task keeps its id and is reparented, so ids/hrefs survive.
 */
function uniqueInboxIdentity(
  base: string,
  used: ReadonlySet<string>,
): string {
  if (!used.has(base)) return base;
  let suffix = 2;
  for (;;) {
    const candidate = `${base}-${suffix}`;
    if (!used.has(candidate)) return candidate;
    suffix += 1;
  }
}

/**
 * Effective CalDAV identity for a backup task row. A null/empty stored field
 * resolves through the same implicit conventions as `caldavStore`'s collection
 * queries (`${id}@morrow` for ical_uid, `${id}.ics` for caldav_href), so an
 * explicit identity moved into a collection cannot collide with another
 * task's implicit identity.
 */
function backupTaskIdentityValue(
  row: BackupRow,
  field: "ical_uid" | "caldav_href",
): string | null {
  const value = row[field];
  if (typeof value === "string" && value !== "") return value;
  const id = row["id"];
  if (typeof id !== "string" || id === "") return null;
  return field === "ical_uid" ? `${id}@morrow` : `${id}.ics`;
}

/**
 * Resolve live CalDAV identity collisions introduced by reparenting duplicate
 * Inboxes' tasks into one keeper collection. Collisions that already existed
 * inside the same original list are left alone (a malformed backup must still
 * be rejected by the unique index); only identities meeting across original
 * collections are renamed deterministically (`value~taskId`).
 *
 * The keeper collection's CalDAV scope includes both its explicit Inbox list
 * and the owner's virtual Inbox (`list_id IS NULL`), so both sources seed the
 * keeper's in-use identity map and implicit identities are tracked too.
 */
function reparentInboxTasksWithIdentityRepair(
  tasks: BackupRow[],
  remap: ReadonlyMap<string, string>,
  keeperOwners: ReadonlyMap<string, string>,
): BackupRow[] {
  const nextTasks = tasks.map((row) => {
    const listId = typeof row["list_id"] === "string" ? row["list_id"] : null;
    const keeper = listId ? remap.get(listId) : undefined;
    return keeper ? { ...row, list_id: keeper } : row;
  });
  const keeperIds = new Set(remap.values());
  const keeperByOwner = new Map<string, string>();
  for (const [keeperId, ownerId] of keeperOwners) {
    if (keeperId !== "" && ownerId !== "") keeperByOwner.set(ownerId, keeperId);
  }
  const fields = ["ical_uid", "caldav_href"] as const;
  const globalUsed: Record<(typeof fields)[number], Set<string>> = {
    ical_uid: new Set(),
    caldav_href: new Set(),
  };
  for (const row of nextTasks) {
    if (row["deleted_at"] != null) continue;
    for (const field of fields) {
      const value = backupTaskIdentityValue(row, field);
      if (value !== null) globalUsed[field].add(value);
    }
  }
  // For each keeper, map identity value -> original collection that
  // contributed it. Only tasks moved from a different original list may be
  // renamed. Virtual Inbox tasks share a sentinel origin so collisions among
  // them stay untouched; the sentinel never equals a real list id.
  const VIRTUAL_INBOX_ORIGIN = "";
  const keeperIdentityOrigin = new Map<
    string,
    Record<(typeof fields)[number], Map<string, string>>
  >();
  const usedFor = (keeperId: string) => {
    let used = keeperIdentityOrigin.get(keeperId);
    if (!used) {
      used = { ical_uid: new Map(), caldav_href: new Map() };
      keeperIdentityOrigin.set(keeperId, used);
    }
    return used;
  };
  const seedUseds = (
    keeperId: string,
    row: BackupRow,
    origin: string,
  ): void => {
    const used = usedFor(keeperId);
    for (const field of fields) {
      const value = backupTaskIdentityValue(row, field);
      if (value !== null && !used[field].has(value)) {
        used[field].set(value, origin);
      }
    }
  };
  const moving: Array<{ row: BackupRow; originalListId: string; keeperId: string }> =
    [];
  for (let index = 0; index < tasks.length; index += 1) {
    const original = tasks[index];
    const row = nextTasks[index];
    if (!original || !row) continue;
    if (row["deleted_at"] != null) continue;
    const originalListId =
      typeof original["list_id"] === "string" && original["list_id"] !== ""
        ? original["list_id"]
        : null;
    if (originalListId) {
      const keeperId = remap.get(originalListId);
      if (keeperId) {
        moving.push({ row, originalListId, keeperId });
        continue;
      }
      if (!keeperIds.has(originalListId)) continue;
      seedUseds(originalListId, row, originalListId);
      continue;
    }
    const ownerId =
      typeof row["user_id"] === "string" ? row["user_id"] : null;
    const keeperId = ownerId ? keeperByOwner.get(ownerId) : undefined;
    if (keeperId) seedUseds(keeperId, row, VIRTUAL_INBOX_ORIGIN);
  }
  moving.sort((left, right) => {
    const created = String(left.row["created_at"] ?? "").localeCompare(
      String(right.row["created_at"] ?? ""),
    );
    return created !== 0
      ? created
      : String(left.row["id"] ?? "").localeCompare(
          String(right.row["id"] ?? ""),
        );
  });
  for (const { row, originalListId, keeperId } of moving) {
    const used = usedFor(keeperId);
    for (const field of fields) {
      const value = backupTaskIdentityValue(row, field);
      if (value === null) continue;
      const existingOrigin = used[field].get(value);
      if (existingOrigin === undefined) {
        used[field].set(value, originalListId);
        continue;
      }
      if (existingOrigin === originalListId) continue;
      const replacement = uniqueInboxIdentity(
        `${value}~${String(row["id"] ?? "")}`,
        globalUsed[field],
      );
      globalUsed[field].add(replacement);
      used[field].set(replacement, originalListId);
      row[field] = replacement;
    }
  }
  return nextTasks;
}

function uniqueInboxExceptionHref(
  base: string,
  exceptionId: string,
  used: ReadonlySet<string>,
): string {
  const safeId =
    exceptionId.replace(/[^A-Za-z0-9._~-]/g, "_") || "exception";
  const parts = base.split("/");
  const prefix = parts.slice(0, -1);
  const leaf = parts[parts.length - 1] ?? "";
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    let suffix = attempt === 0 ? `~${safeId}` : `~${safeId}-${attempt}`;
    if (suffix.length > 127) suffix = suffix.slice(-127);
    let filename = `${leaf}${suffix}`;
    if (filename.length > 128) {
      filename = `${leaf.slice(0, Math.max(0, 128 - suffix.length))}${suffix}`;
    }
    if (filename === "") filename = suffix;
    let candidate = [...prefix, filename].join("/");
    if (candidate.length > 512) {
      const excess = candidate.length - 512;
      if (filename.length - excess >= 1) {
        filename = filename.slice(0, filename.length - excess);
        candidate = [...prefix, filename].join("/");
      }
    }
    if (
      candidate !== base &&
      candidate.length <= 512 &&
      !used.has(candidate)
    ) {
      return candidate;
    }
  }
  throw new Error("could not allocate a unique recurrence exception href");
}

/**
 * After duplicate Inboxes are merged, recurrence exceptions whose tasks moved
 * into the keeper collection share the keeper's exception namespace (the DB
 * unique index only scopes hrefs per task). Rename colliding moved exceptions
 * deterministically against keeper tasks/exceptions and each other so CalDAV
 * href resolution is never ambiguous. Existing keeper rows keep their hrefs.
 */
function repairInboxExceptionsWithHrefRepair(
  exceptions: BackupRow[],
  originalTasks: BackupRow[],
  nextTasks: BackupRow[],
  remap: ReadonlyMap<string, string>,
  keeperOwners: ReadonlyMap<string, string>,
): BackupRow[] {
  if (exceptions.length === 0 || remap.size === 0) return exceptions;
  const originalTaskById = new Map<string, BackupRow>();
  for (const row of originalTasks) {
    const id = row["id"];
    if (typeof id === "string" && id !== "") originalTaskById.set(id, row);
  }
  const nextTaskById = new Map<string, BackupRow>();
  for (const row of nextTasks) {
    const id = row["id"];
    if (typeof id === "string" && id !== "") nextTaskById.set(id, row);
  }
  const isMovedTask = (taskId: string): boolean => {
    const original = originalTaskById.get(taskId);
    const next = nextTaskById.get(taskId);
    if (!original || !next || next["deleted_at"] != null) return false;
    const originalListId =
      typeof original["list_id"] === "string" ? original["list_id"] : null;
    return Boolean(originalListId && remap.has(originalListId));
  };
  const nextExceptions = exceptions.map((row) => ({ ...row }));
  const keeperIds = new Set(remap.values());
  for (const keeperId of keeperIds) {
    const ownerId = keeperOwners.get(keeperId);
    const used = new Set<string>();
    const taskIdsInScope = new Set<string>();
    for (const task of nextTasks) {
      if (task["deleted_at"] != null) continue;
      const listId =
        typeof task["list_id"] === "string" ? task["list_id"] : null;
      const inScope =
        listId === keeperId ||
        (listId === null && Boolean(ownerId) && task["user_id"] === ownerId);
      if (!inScope) continue;
      const taskId = task["id"];
      if (typeof taskId === "string" && taskId !== "") {
        taskIdsInScope.add(taskId);
      }
      const href = task["caldav_href"];
      if (typeof href === "string" && href !== "") {
        used.add(href);
      } else if (typeof taskId === "string" && taskId !== "") {
        used.add(`${taskId}.ics`);
      }
    }
    const keeperExceptions: number[] = [];
    const movedExceptions: number[] = [];
    for (let index = 0; index < nextExceptions.length; index += 1) {
      const row = nextExceptions[index];
      if (!row || row["deleted_at"] != null) continue;
      const taskId = row["task_id"];
      if (typeof taskId !== "string" || !taskIdsInScope.has(taskId)) continue;
      if (isMovedTask(taskId)) movedExceptions.push(index);
      else keeperExceptions.push(index);
    }
    for (const index of keeperExceptions) {
      const row = nextExceptions[index];
      const href = row?.["caldav_href"];
      if (typeof href === "string" && href !== "") used.add(href);
    }
    movedExceptions.sort((left, right) => {
      const a = nextExceptions[left];
      const b = nextExceptions[right];
      const created = String(a?.["created_at"] ?? "").localeCompare(
        String(b?.["created_at"] ?? ""),
      );
      return created !== 0
        ? created
        : String(a?.["id"] ?? "").localeCompare(String(b?.["id"] ?? ""));
    });
    for (const index of movedExceptions) {
      const row = nextExceptions[index];
      if (!row) continue;
      const href = row["caldav_href"];
      if (typeof href !== "string" || href === "") continue;
      if (!used.has(href)) {
        used.add(href);
        continue;
      }
      const id = typeof row["id"] === "string" ? row["id"] : "";
      const replacement = uniqueInboxExceptionHref(href, id, used);
      used.add(replacement);
      row["caldav_href"] = replacement;
    }
  }
  return nextExceptions;
}

export function dedupeInboxLists(
  data: BackupData,
  deletedAt = new Date().toISOString(),
): BackupData {
  const groups = new Map<string, BackupRow[]>();
  for (const row of data.lists) {
    if (row["deleted_at"] != null) continue;
    if (row["is_inbox"] !== 1 && row["is_inbox"] !== true) continue;
    const userId = typeof row["user_id"] === "string" ? row["user_id"] : "";
    const rows = groups.get(userId) ?? [];
    rows.push(row);
    groups.set(userId, rows);
  }
  const remap = new Map<string, string>();
  for (const rows of groups.values()) {
    if (rows.length < 2) continue;
    rows.sort((left, right) => {
      const created =
        String(left["created_at"] ?? "").localeCompare(
          String(right["created_at"] ?? ""),
        );
      return created !== 0
        ? created
        : String(left["id"] ?? "").localeCompare(String(right["id"] ?? ""));
    });
    const keeper = rows[0];
    const keeperId = typeof keeper?.["id"] === "string" ? keeper["id"] : null;
    if (!keeperId) continue;
    for (const row of rows.slice(1)) {
      if (typeof row["id"] === "string") remap.set(row["id"], keeperId);
    }
  }
  if (remap.size === 0) return data;

  const keeperIds = new Set(remap.values());
  const keeperOwners = new Map<string, string>();
  for (const row of data.lists) {
    const id = typeof row["id"] === "string" ? row["id"] : "";
    if (!keeperIds.has(id)) continue;
    const userId = typeof row["user_id"] === "string" ? row["user_id"] : "";
    if (userId !== "") keeperOwners.set(id, userId);
  }
  const tasks = reparentInboxTasksWithIdentityRepair(
    data.tasks,
    remap,
    keeperOwners,
  );
  let taskRecurrenceExceptions = data.taskRecurrenceExceptions;
  if (taskRecurrenceExceptions) {
    taskRecurrenceExceptions = repairInboxExceptionsWithHrefRepair(
      taskRecurrenceExceptions,
      data.tasks,
      tasks,
      remap,
      keeperOwners,
    );
  }
  let listMembers = data.listMembers;
  if (listMembers) {
    const seen = new Set<string>();
    const next: BackupRow[] = [];
    for (const row of listMembers) {
      const listId = typeof row["list_id"] === "string" ? row["list_id"] : "";
      const keeper = remap.get(listId) ?? listId;
      const key = `${keeper}:${String(row["user_id"] ?? "")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      next.push(keeper === listId ? row : { ...row, list_id: keeper });
    }
    listMembers = next;
  }
  const lists = data.lists.map((row) => {
    const id = typeof row["id"] === "string" ? row["id"] : "";
    if (!remap.has(id)) return row;
    const rev = row["rev"];
    return {
      ...row,
      is_inbox: 0,
      deleted_at: deletedAt,
      ...(typeof rev === "number" ? { rev: rev + 1 } : {}),
    };
  });
  return {
    ...data,
    lists,
    tasks,
    listMembers,
    ...(data.taskRecurrenceExceptions !== undefined
      ? { taskRecurrenceExceptions }
      : {}),
  };
}

/**
 * Map a SQLite constraint failure during backup apply to an operator-facing
 * detail string, or return null when the error is not a constraint failure
 * (genuinely unexpected errors must keep surfacing as 500s).
 *
 * A signed backup can still violate schema constraints the format layer does
 * not check (a subtask pointing at a missing task, an out-of-enum task
 * status, a NULL into a NOT NULL column). better-sqlite3 reports these with
 * `code: "SQLITE_CONSTRAINT_*"`; matching the prefix broadly catches the
 * UNIQUE / PRIMARYKEY / FOREIGNKEY / CHECK / NOTNULL family (and any future
 * member) in one place. The detail names only the constraint kind (plus a
 * sanitized check/constraint name when SQLite provides one) — never the raw
 * SQL statement or a stack trace.
 */
function sqliteConstraintDetail(err: unknown): string | null {
  if (!(err instanceof Error)) return null;
  const codeValue = (err as unknown as { code?: unknown }).code;
  const rawCode = typeof codeValue === "string" ? codeValue : "";
  const suffix = rawCode.startsWith("SQLITE_CONSTRAINT")
    ? rawCode.slice("SQLITE_CONSTRAINT".length).replace(/^_/, "")
    : "";
  const message = err.message;
  const checkName =
    /CHECK constraint failed:\s*([A-Za-z0-9_]+)/.exec(message)?.[1] ?? null;
  const notNullTarget =
    /NOT NULL constraint failed:\s*([A-Za-z0-9_.]+)/.exec(message)?.[1] ?? null;

  const isUnique =
    suffix === "UNIQUE" ||
    suffix === "PRIMARYKEY" ||
    /UNIQUE constraint failed/.test(message) ||
    /PRIMARY KEY/.test(message);
  if (isUnique) {
    const collectionIdentity =
      /UNIQUE constraint failed: .*(tasks\.(ical_uid|caldav_href)|tasks_collection_(ical_uid|caldav_href)_unique|task_recurrence_exceptions)/.test(
        message,
      );
    return collectionIdentity
      ? `backup contains a duplicate collection identity: ${message}`
      : `backup contains conflicting unique values: ${message}`;
  }
  if (
    suffix === "FOREIGNKEY" ||
    /FOREIGN KEY constraint failed/.test(message)
  ) {
    return "backup violates a foreign key constraint (a referenced row is missing)";
  }
  if (suffix === "CHECK" || /CHECK constraint failed/.test(message)) {
    return checkName
      ? `backup violates a check constraint (${checkName})`
      : "backup violates a check constraint";
  }
  if (suffix === "NOTNULL" || notNullTarget) {
    return notNullTarget
      ? `backup violates a not-null constraint (${notNullTarget})`
      : "backup violates a not-null constraint";
  }
  if (rawCode.startsWith("SQLITE_CONSTRAINT")) {
    // An unrecognised SQLITE_CONSTRAINT_* member is still a property of the
    // backup payload, not a server fault. Report the kind word only.
    const kind = /^[A-Z]+$/.test(suffix) ? ` (${suffix.toLowerCase()})` : "";
    return `backup violates a sqlite constraint${kind}`;
  }
  return null;
}

/**
 * Replace a handle's allowlisted tables with a verified backup document.
 * Users/sessions/push/deliveries/scheduler state are preserved (excluded
 * from the format); settings are replaced key-by-key for allowlisted keys
 * only. integrity_check + foreign_key_check run INSIDE the transaction.
 */
export function applyBackupDocument(
  db: BackupDb,
  document: BackupDocument,
): { stubbedUsers: string[] } {
  const primaryOwnerId =
    typeof document.primaryOwnerId === "string"
      ? document.primaryOwnerId
      : null;
  const data = dedupeInboxLists(
    remapBackupPrimaryOwner(
      db,
      // Import apply stays strict for settings: `verifyParsedBackup` is the
      // primary gate, and this is defense in depth for direct callers. The
      // lenient normalize/drop hygiene is export-only.
      sanitizeBackupData(document.data, {
        includeConversations: true,
        settingsMode: "strict",
      }),
      { primaryOwnerId },
    ),
    document.exportedAt,
  );
  let stubbedUsers: string[] = [];
  const tx = db.transaction(() => {
    // Users are excluded from the payload; stub the referenced ones first so
    // the inserts below satisfy `users.id` foreign keys (fresh restores).
    stubbedUsers = ensureBackupUsers(db, data, { primaryOwnerId });
    // Deliveries are operational, not backed up: drop history for the tasks
    // being replaced (leases/sending are cleared again in restore.ts).
    try {
      db.prepare("DELETE FROM deliveries").run();
    } catch {
      // deliveries may not exist on very old handles; non-fatal.
    }
    // Children first (task_completions → tasks → lists; messages cascade
    // from conversations, which are import-only in the current format).
    for (const table of [
      "subtasks",
      "task_tags",
      "task_completions",
      "task_recurrence_exceptions",
      "tasks",
      "tags",
      "daily_notes",
      "list_members",
      "lists",
      "agent_conversations",
      "activity",
    ] as const) {
      db.prepare(`DELETE FROM ${quoteIdent(table)}`).run();
    }

    const insertRows = (table: BackupTableKey, rows: BackupRow[]): void => {
      const physical = BACKUP_PHYSICAL_TABLE[table];
      const columns = BACKUP_TABLE_ALLOWLIST[table];
      for (const row of rows) {
        const present = columns.filter((c) =>
          Object.prototype.hasOwnProperty.call(row, c),
        );
        if (present.length === 0) continue;
        db.prepare(
          `INSERT INTO ${quoteIdent(physical)} (${present.map(quoteIdent).join(", ")}) VALUES (${present.map(() => "?").join(", ")})`,
        ).run(...present.map((c) => (row[c] ?? null) as unknown));
      }
    };

    insertRows("lists", data.lists);
    insertRows("listMembers", data.listMembers ?? []);
    insertRows("tags", data.tags ?? []);
    insertRows("dailyNotes", data.dailyNotes ?? []);
    insertRows("tasks", data.tasks);
    insertRows("taskTags", data.taskTags ?? []);
    insertRows("subtasks", data.subtasks ?? []);
    insertRows("taskCompletions", data.taskCompletions);
    insertRows(
      "taskRecurrenceExceptions",
      data.taskRecurrenceExceptions ?? [],
    );
    insertRows("conversations", data.conversations ?? []);
    insertRows("activity", data.activity);

    // Keep AUTOINCREMENT cursors above the re-inserted explicit seq values.
    try {
      db.prepare(
        `UPDATE sqlite_sequence SET seq = (SELECT COALESCE(MAX(seq), 0) FROM activity) WHERE name = 'activity'`,
      ).run();
    } catch {
      // sqlite_sequence may not exist on some handles; MAX(seq)+1 still works.
    }

    // Settings: replace allowlisted keys, preserve everything else (secrets).
    for (const key of BACKUP_SETTINGS_ALLOWLIST) {
      db.prepare("DELETE FROM settings WHERE key = ?").run(key);
    }
    const now = new Date().toISOString();
    for (const [key, value] of Object.entries(data.settings)) {
      db.prepare(
        `INSERT INTO settings (key, value, rev, updated_at) VALUES (?, ?, 1, ?)`,
      ).run(key, typeof value === "string" ? value : JSON.stringify(value), now);
    }

    const integrity = pragmaRows(db, "integrity_check") as Array<{
      integrity_check?: string;
    }>;
    const integrityOk =
      integrity.length === 1 && integrity[0]?.["integrity_check"] === "ok";
    if (!integrityOk) {
      throw new BackupVerificationError([
        `restored DB failed integrity_check: ${JSON.stringify(integrity).slice(0, 200)}`,
      ]);
    }
    const foreignKeys = pragmaRows(db, "foreign_key_check");
    if (foreignKeys.length > 0) {
      throw new BackupVerificationError([
        `restored DB failed foreign_key_check (${foreignKeys.length} violation(s))`,
      ]);
    }
  });
  try {
    tx();
  } catch (err) {
    if (err instanceof BackupVerificationError) throw err;
    const constraint = sqliteConstraintDetail(err);
    if (constraint) {
      throw new BackupVerificationError([constraint]);
    }
    throw err;
  }
  return { stubbedUsers };
}

// ---------------------------------------------------------------------------
// Non-secret settings surface (GET/PATCH /api/settings)
// ---------------------------------------------------------------------------

/** True for secret-like keys that must never cross the settings API. */
export function isSecretLikeKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

/** Drop secret-like keys from a settings object (defense in depth). */
export function stripSecretSettings(
  settings: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (!SECRET_KEY_PATTERN.test(key)) out[key] = value;
  }
  return out;
}

