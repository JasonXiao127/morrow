/**
 * Attachments (v0.2): files attached to a task.
 *
 * Files are stored outside SQLite under ATTACHMENTS_DIR (default: next to
 * the effective database, `dirname(resolveDatabasePath())/attachments`)
 * with generated names and mode 0600. The database keeps
 * only metadata + SHA-256. Downloads always require the session cookie and
 * ownership is re-checked before the file is streamed, so a guessed id cannot
 * cross accounts. JSON backups intentionally exclude attachment bytes.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getDb, resolveDatabasePath } from "@morrow/db";
import { recordActivity } from "@morrow/domain";
import { newId, nowIso } from "@morrow/shared";
import { canAccessTask } from "./access.js";
import { requireAuth } from "./authz.js";
import { trimmedPathValue } from "./config.js";
import {
  badRequest,
  notFound,
  sendProblem,
} from "./errors.js";
import {
  checkIdempotencyKey,
  payloadHashFor,
  replayOrConflict,
  storeOperationTx,
} from "./httpSupport.js";

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS_PER_TASK = 20;

function isFileTooLarge(error: unknown): boolean {
  const candidate = error as { code?: string; name?: string };
  return (
    candidate?.code === "FST_REQ_FILE_TOO_LARGE" ||
    candidate?.name === "RequestFileTooLargeError"
  );
}

export interface AttachmentRow {
  id: string;
  task_id: string;
  user_id: string;
  filename: string;
  mime_type: string;
  bytes: number;
  sha256: string;
  storage_path: string;
  rev: number;
  created_at: string;
  deleted_at: string | null;
}

export function resolveAttachmentsDir(): string {
  // Blank/whitespace-only ATTACHMENTS_DIR counts as unset (ends trimmed
  // only, internal spaces preserved) — same semantics as BACKUP_DIR.
  const explicit = trimmedPathValue(process.env["ATTACHMENTS_DIR"]);
  if (explicit) {
    return path.resolve(explicit);
  }
  // Keep attachment bytes on the same persistent volume as the database.
  // Derive from the shared @morrow/db resolver (not DATABASE_PATH/cwd
  // re-derived here) so an unset DATABASE_PATH lands next to the effective
  // /data/morrow.db instead of ./data/attachments.
  return path.resolve(path.dirname(resolveDatabasePath()), "attachments");
}

function authed(req: FastifyRequest, reply: FastifyReply) {
  return requireAuth(req, reply);
}

function liveTask(userId: string, taskId: string): { id: string } | null {
  return canAccessTask(userId, taskId) ? { id: taskId } : null;
}

function getAttachment(userId: string, id: string): AttachmentRow | null {
  const row = getDb()
    .prepare("SELECT * FROM attachments WHERE id = ?")
    .get(id) as AttachmentRow | undefined;
  if (!row) return null;
  return canAccessTask(userId, row.task_id) ? row : null;
}

/** Metadata lookup for the CalDAV-authenticated download route. */
export function attachmentRowById(id: string): AttachmentRow | null {
  try {
    const row = getDb()
      .prepare("SELECT * FROM attachments WHERE id = ?")
      .get(id) as AttachmentRow | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

function publicAttachment(row: AttachmentRow): Record<string, unknown> {
  return {
    id: row.id,
    taskId: row.task_id,
    filename: row.filename,
    mimeType: row.mime_type,
    bytes: row.bytes,
    sha256: row.sha256,
    rev: row.rev,
    createdAt: row.created_at,
    url: `/api/attachments/${row.id}/download`,
  };
}

/**
 * `If-None-Match` test for a GET download: `*` matches any existing
 * representation, and each list token compares weakly (RFC 9110 §13.1.2
 * uses weak comparison for If-None-Match), so `W/"<sha256>"` also matches.
 */
function ifNoneMatchMatches(
  header: string | string[] | undefined,
  sha256: string,
): boolean {
  if (header === undefined) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  for (const token of raw.split(",")) {
    const value = token.trim();
    if (value === "*") return true;
    const weak = /^W\/(.*)$/.exec(value);
    const candidate = weak ? weak[1]!.trim() : value;
    if (candidate === `"${sha256}"`) return true;
  }
  return false;
}

function safeFilename(raw: string): string {
  const base = path.basename(raw || "attachment");
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/["\\/]/g, "_")
    .trim()
    .slice(0, 200);
  return cleaned || "attachment";
}

const MIME_TYPE_PATTERN = /^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/;

function safeMimeType(raw: string | undefined): string {
  const value = raw ?? "";
  if (value.length === 0 || value.length > 200) return "application/octet-stream";
  return MIME_TYPE_PATTERN.test(value) ? value : "application/octet-stream";
}

/**
 * Resolve an attachment path only when both the lexical path and its realpath
 * stay inside ATTACHMENTS_DIR. This blocks a symlink planted inside the dir
 * from turning a download/delete into arbitrary filesystem access.
 */
export function safeAttachmentPath(storagePath: string): string | null {
  try {
    const dir = fs.realpathSync(resolveAttachmentsDir());
    const file = fs.realpathSync(path.resolve(storagePath));
    if (file === dir || !file.startsWith(dir + path.sep)) return null;
    return file;
  } catch {
    return null;
  }
}

/** In-flight uploads write `.upload-<id>` temp files; leave them alone this long. */
export const ATTACHMENT_UPLOAD_GRACE_MS = 60 * 60 * 1000;

/** Minimal DB surface so callers can pass a live handle or a test double. */
export interface AttachmentSweepDb {
  prepare(sql: string): { all(): unknown[] };
}

export interface SweepOrphanAttachmentFilesOptions {
  /** Defaults to `resolveAttachmentsDir()`. */
  dir?: string;
  /** Clock for the upload grace window; defaults to now. */
  now?: Date;
  /** How long a `.upload-*` temp file counts as in-flight. Defaults to 1 hour. */
  uploadGraceMs?: number;
  /** Report what would be removed without unlinking anything. */
  dryRun?: boolean;
}

export interface SweepOrphanAttachmentFilesResult {
  /** Files unlinked (or that would be unlinked on a dry run). */
  removed: number;
  /** Files kept because an `attachments` row references them. */
  kept: number;
  /** Recent `.upload-*` temp files kept as possibly in-flight. */
  skippedRecent: number;
  /** Per-file stat/unlink failures; never thrown. */
  errors: number;
  dryRun: boolean;
}

/**
 * Remove attachment bytes that no `attachments` row references.
 *
 * A task delete cascades its attachment rows but leaves the files behind, and
 * a crashed upload can leave a `.upload-*` temp file. This sweeper reconciles
 * the directory with the database. Soft-deleted rows still count as
 * referenced: their metadata is the only pointer to the bytes. Only regular
 * files directly inside the attachments directory are considered; symlinks and
 * subdirectories are neither followed nor deleted. A database read failure
 * throws before anything is removed, so a broken handle can never look like
 * "every file is an orphan".
 */
export function sweepOrphanAttachmentFiles(
  db: AttachmentSweepDb,
  options: SweepOrphanAttachmentFilesOptions = {},
): SweepOrphanAttachmentFilesResult {
  const dir = path.resolve(options.dir ?? resolveAttachmentsDir());
  const dryRun = options.dryRun === true;
  const nowMs = (options.now ?? new Date()).getTime();
  const uploadGraceMs = options.uploadGraceMs ?? ATTACHMENT_UPLOAD_GRACE_MS;
  const result: SweepOrphanAttachmentFilesResult = {
    removed: 0,
    kept: 0,
    skippedRecent: 0,
    errors: 0,
    dryRun,
  };

  // Every row, including soft-deleted ones. Their bytes must never be swept.
  const rows = db
    .prepare("SELECT storage_path FROM attachments")
    .all() as Array<{ storage_path?: unknown }>;
  const referenced = new Set<string>();
  for (const row of rows) {
    if (typeof row.storage_path !== "string" || row.storage_path === "") continue;
    referenced.add(path.resolve(row.storage_path));
    if (!path.isAbsolute(row.storage_path)) {
      // Defensive: a relative path belongs to the attachments directory.
      referenced.add(path.resolve(dir, row.storage_path));
    }
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return result;
    throw err;
  }
  let dirReal: string;
  try {
    dirReal = fs.realpathSync(dir);
  } catch {
    // Cannot prove containment; do not delete anything.
    result.errors += 1;
    return result;
  }

  for (const entry of entries) {
    // `isFile` is lstat-based on Dirent: symlinks are false and directories
    // are excluded here, so a planted link is never followed.
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    const fullPath = path.join(dir, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(fullPath);
    } catch {
      result.errors += 1;
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;

    if (referenced.has(path.resolve(fullPath))) {
      result.kept += 1;
      continue;
    }
    if (
      entry.name.startsWith(".upload-") &&
      nowMs - stat.mtimeMs < uploadGraceMs
    ) {
      result.skippedRecent += 1;
      continue;
    }

    let real: string;
    try {
      real = fs.realpathSync(fullPath);
    } catch {
      result.errors += 1;
      continue;
    }
    if (real !== dirReal && !real.startsWith(dirReal + path.sep)) {
      // A parent symlink could otherwise point the unlink outside.
      result.kept += 1;
      continue;
    }
    if (dryRun) {
      result.removed += 1;
      continue;
    }
    try {
      fs.unlinkSync(fullPath);
      result.removed += 1;
    } catch {
      result.errors += 1;
    }
  }
  return result;
}

export function contentDispositionFilename(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "_");
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function audit(
  userId: string,
  action: string,
  id: string,
  before: unknown,
  after: unknown,
  summary: string,
): void {
  try {
    recordActivity(getDb(), {
      actor: "user",
      actorId: userId,
      userId,
      action,
      entityType: "attachment",
      entityId: id,
      before,
      after,
      summary,
    });
  } catch {
    // Audit is best-effort.
  }
}

export async function registerAttachmentRoutes(
  app: FastifyInstance,
): Promise<void> {
  app.get("/api/tasks/:id/attachments", async (req, reply) => {
    const auth = authed(req, reply);
    if (!auth) return reply;
    const taskId = (req.params as { id?: string }).id ?? "";
    if (!liveTask(auth.user.id, taskId)) return notFound(req, reply);
    const rows = getDb()
      .prepare(
        `SELECT * FROM attachments
          WHERE task_id = ? AND deleted_at IS NULL
          ORDER BY created_at ASC`,
      )
      .all(taskId) as AttachmentRow[];
    return reply.send({ attachments: rows.map(publicAttachment) });
  });

  app.post(
    "/api/tasks/:id/attachments",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const auth = authed(req, reply);
      if (!auth) return reply;
      // Format first: a present-but-invalid Idempotency-Key is a 400 before
      // any bytes are streamed or stored.
      const checkedKey = checkIdempotencyKey(req, reply);
      if (!checkedKey.ok) return reply;
      const key = checkedKey.key;
      const taskId = (req.params as { id?: string }).id ?? "";
      if (!liveTask(auth.user.id, taskId)) return notFound(req, reply);
      if (!req.isMultipart()) {
        return badRequest(
          req,
          reply,
          "Send multipart/form-data with the file in field 'file'.",
          "multipart_required",
        );
      }
      const count = getDb()
        .prepare(
          `SELECT COUNT(*) AS n FROM attachments
            WHERE task_id = ? AND deleted_at IS NULL`,
        )
        .get(taskId) as { n: number };
      // With a key the fast-fail is skipped: a retry of the upload that
      // filled the last slot must still replay (the conditional insert
      // below keeps the cap exact for genuinely new uploads).
      if (!key && count.n >= MAX_ATTACHMENTS_PER_TASK) {
        return badRequest(
          req,
          reply,
          `A task can have at most ${MAX_ATTACHMENTS_PER_TASK} attachments.`,
          "too_many_attachments",
        );
      }

      let filePart:
        | {
            filename: string;
            mimeType: string;
            storagePath: string;
            tempPath: string;
            bytes: number;
            sha256: string;
          }
        | null = null;
      // Single owned path for the bytes being collected/published: a
      // `.upload-*` temp until the atomic rename, then the final path until
      // the DB row commits, then null. Cleanup unlinks whichever path is still
      // uncommitted, so every thrown/early-return path (files limit, premature
      // close, field limit, later-part size error, replay, DB failure) drops
      // the temp file instead of leaking it.
      let pendingUnlinkPath: string | null = null;
      const cleanupPending = (): void => {
        const target = pendingUnlinkPath;
        pendingUnlinkPath = null;
        if (!target) return;
        try {
          fs.unlinkSync(target);
        } catch {
          // best-effort cleanup
        }
      };
      const dir = resolveAttachmentsDir();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // Enforce the attachment cap before buffering: the global multipart
      // limit is BACKUP_MAX_MB (up to 128 MiB), so without a per-request limit
      // an attachment upload could sit in heap far beyond 10 MiB.
      try {
        for await (const part of req.parts({
          limits: { fileSize: MAX_ATTACHMENT_BYTES + 1 },
        })) {
          if (part.type !== "file") continue;
          if (filePart) {
            // Drain unexpected extra files rather than failing a partially
            // uploaded request.
            part.file.resume();
            continue;
          }
          // Stream straight to a temp file while hashing and enforcing the
          // byte cap. Nothing is buffered in heap, so a 10 MiB upload costs a
          // file descriptor and a 64 KiB stream chunk, not 10 MiB of RSS.
          const id = newId();
          const tempPath = path.join(dir, `.upload-${id}`);
          const storagePath = path.join(dir, id);
          const hash = crypto.createHash("sha256");
          let bytes = 0;
          let tooLarge = false;
          pendingUnlinkPath = tempPath;
          const meter = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              bytes += chunk.length;
              if (bytes > MAX_ATTACHMENT_BYTES) {
                tooLarge = true;
                callback(
                  Object.assign(new Error("attachment too large"), {
                    code: "ATTACHMENT_TOO_LARGE",
                  }),
                );
                return;
              }
              hash.update(chunk);
              callback(null, chunk);
            },
          });
          try {
            await pipeline(
              part.file,
              meter,
              fs.createWriteStream(tempPath, { mode: 0o600 }),
            );
          } catch (error) {
            cleanupPending();
            if (
              tooLarge ||
              isFileTooLarge(error) ||
              (error as { code?: string })?.code === "ATTACHMENT_TOO_LARGE"
            ) {
              return sendProblem(req, reply, 413, "Payload Too Large", {
                detail: `Attachments are limited to ${MAX_ATTACHMENT_BYTES} bytes.`,
                code: "attachment_too_large",
              });
            }
            throw error;
          }
          if (part.file.truncated || bytes > MAX_ATTACHMENT_BYTES) {
            cleanupPending();
            return sendProblem(req, reply, 413, "Payload Too Large", {
              detail: `Attachments are limited to ${MAX_ATTACHMENT_BYTES} bytes.`,
              code: "attachment_too_large",
            });
          }
          try {
            fs.chmodSync(tempPath, 0o600);
          } catch {
            // Best-effort on filesystems without POSIX modes.
          }
          filePart = {
            filename: safeFilename(part.filename ?? "attachment"),
            mimeType: safeMimeType(part.mimetype),
            storagePath,
            tempPath,
            bytes,
            sha256: hash.digest("hex"),
          };
        }
      } catch (error) {
        cleanupPending();
        if (isFileTooLarge(error)) {
          return sendProblem(req, reply, 413, "Payload Too Large", {
            detail: `Attachments are limited to ${MAX_ATTACHMENT_BYTES} bytes.`,
            code: "attachment_too_large",
          });
        }
        throw error;
      }
      if (!filePart) {
        cleanupPending();
        return badRequest(req, reply, "No file was uploaded.", "missing_file");
      }

      // Idempotency replay: the payload hash covers the streamed bytes
      // (SHA-256), the task, and the sanitized filename/mime. Same key +
      // same payload replays the stored public attachment; same key +
      // different payload is a 409. Either way the temp upload is dropped.
      let opId: string | null;
      let payloadHash: string | null;
      let replay: FastifyReply | null;
      try {
        opId = key
          ? `attachment:create:${auth.user.id}:${taskId}:${key}`
          : null;
        payloadHash = key
          ? payloadHashFor({
              taskId,
              filename: filePart.filename,
              mimeType: filePart.mimeType,
              bytes: filePart.bytes,
              sha256: filePart.sha256,
            })
          : null;
        replay = replayOrConflict(req, reply, opId, payloadHash);
      } catch (error) {
        cleanupPending();
        throw error;
      }
      if (replay) {
        cleanupPending();
        return replay;
      }

      const id = path.basename(filePart.storagePath);
      try {
        // Atomic publish: the final name never exists with partial bytes.
        fs.renameSync(filePart.tempPath, filePart.storagePath);
        pendingUnlinkPath = filePart.storagePath;
      } catch (err) {
        cleanupPending();
        throw err;
      }
      const now = nowIso();
      let inserted = false;
      try {
        // Count and insert in one statement: the pre-stream check above is only
        // a fast fail. Two uploads can both pass that check; the conditional
        // insert keeps the 20-file cap exact. The idempotency record rides
        // the same transaction so a stored key always has its row.
        const createdRow: AttachmentRow = {
          id,
          task_id: taskId,
          user_id: auth.user.id,
          filename: filePart.filename,
          mime_type: filePart.mimeType,
          bytes: filePart.bytes,
          sha256: filePart.sha256,
          storage_path: filePart.storagePath,
          rev: 1,
          created_at: now,
          deleted_at: null,
        };
        const tx = getDb().transaction(() => {
          const info = getDb()
            .prepare(
              `INSERT INTO attachments
                 (id, task_id, user_id, filename, mime_type, bytes, sha256,
                  storage_path, rev, created_at)
               SELECT ?, ?, ?, ?, ?, ?, ?, ?, 1, ?
                WHERE (SELECT COUNT(*) FROM attachments
                        WHERE task_id = ? AND deleted_at IS NULL) < ?`,
            )
            .run(
              id,
              taskId,
              auth.user.id,
              filePart.filename,
              filePart.mimeType,
              filePart.bytes,
              filePart.sha256,
              filePart.storagePath,
              now,
              taskId,
              MAX_ATTACHMENTS_PER_TASK,
            );
          inserted = info.changes === 1;
          if (inserted && opId && payloadHash) {
            storeOperationTx({
              opId,
              kind: "attachment-create",
              entityId: id,
              baseRev: null,
              payloadHash,
              result: publicAttachment(createdRow),
            });
          }
        });
        tx();
      } catch (err) {
        cleanupPending();
        throw err;
      }
      if (!inserted) {
        cleanupPending();
        return badRequest(
          req,
          reply,
          `A task can have at most ${MAX_ATTACHMENTS_PER_TASK} attachments.`,
          "too_many_attachments",
        );
      }
      // The row is committed: the bytes are now owned by it and must not be
      // discarded on the response path.
      pendingUnlinkPath = null;
      const row = getAttachment(auth.user.id, id) as AttachmentRow;
      audit(
        auth.user.id,
        "attachment.create",
        id,
        null,
        publicAttachment(row),
        `attached "${row.filename}"`,
      );
      return reply.code(201).send(publicAttachment(row));
    },
  );

  app.get("/api/attachments/:id/download", async (req, reply) => {
    const auth = authed(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id?: string }).id ?? "";
    const row = getAttachment(auth.user.id, id);
    if (!row || row.deleted_at !== null) return notFound(req, reply);
    const filePath = safeAttachmentPath(row.storage_path);
    if (!filePath) return notFound(req, reply);
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) return notFound(req, reply);
    } catch {
      return notFound(req, reply);
    }
    // Strong ETag from the stored SHA-256 of the bytes: a matching
    // If-None-Match short-circuits to a bodiless 304.
    const etag = `"${row.sha256}"`;
    if (ifNoneMatchMatches(req.headers["if-none-match"], row.sha256)) {
      return reply.code(304).header("ETag", etag).send();
    }
    return reply
      .header("content-type", row.mime_type || "application/octet-stream")
      .header("content-length", String(row.bytes))
      .header("content-disposition", contentDispositionFilename(row.filename))
      .header("x-content-type-options", "nosniff")
      .header("ETag", etag)
      .send(fs.createReadStream(filePath));
  });

  app.delete("/api/attachments/:id", async (req, reply) => {
    const auth = authed(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id?: string }).id ?? "";
    const row = getAttachment(auth.user.id, id);
    if (!row || row.deleted_at !== null) return notFound(req, reply);
    const now = nowIso();
    getDb()
      .prepare(
        `UPDATE attachments
            SET deleted_at = ?, rev = rev + 1
          WHERE id = ?`,
      )
      .run(now, id);
    try {
      const filePath = safeAttachmentPath(row.storage_path);
      if (filePath) fs.unlinkSync(filePath);
    } catch {
      // Missing file is already effectively deleted.
    }
    audit(
      auth.user.id,
      "attachment.delete",
      id,
      publicAttachment(row),
      null,
      `removed "${row.filename}"`,
    );
    return reply.send({ ok: true, id });
  });
}
