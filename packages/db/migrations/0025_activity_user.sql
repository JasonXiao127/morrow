-- Per-user activity provenance (ADR-06 follow-up).
--
-- Immediate MCP batch undo used to be owner-only because activity rows had no
-- account column. Attribute each row to the principal that caused it so the
-- per-user tenancy can undo only its own immediate batches.
--
-- Nullable is deliberate: SQLite cannot add a NOT NULL column to a populated
-- table, and system/legacy rows may have no account. The backfill prefers a
-- user id in actor_id (REST, CalDAV, capture), then the owner of the MCP token
-- that wrote the row, then the workspace owner. New writes always set it when
-- an authenticated principal exists.
ALTER TABLE `activity`
  ADD COLUMN `user_id` text REFERENCES `users`(`id`) ON DELETE SET NULL;
--> statement-breakpoint
UPDATE `activity`
   SET `user_id` = COALESCE(
     (SELECT `u`.`id` FROM `users` `u`
       WHERE `u`.`id` = `activity`.`actor_id`
         AND `u`.`deleted_at` IS NULL
       LIMIT 1),
     (SELECT `t`.`user_id` FROM `mcp_tokens` `t`
       WHERE `t`.`id` = `activity`.`actor_id`
       LIMIT 1),
     (SELECT `id` FROM `users`
       WHERE `role` = 'owner' AND `deleted_at` IS NULL
       ORDER BY `created_at` ASC, `id` ASC LIMIT 1)
   )
 WHERE `user_id` IS NULL;
--> statement-breakpoint
CREATE INDEX `activity_user_batch_idx`
  ON `activity` (`user_id`, `batch_id`);
