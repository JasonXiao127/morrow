-- Per-user proposal ownership (ADR-06, v1.1).
--
-- The default deployment still keeps MCP and proposals owner-only, but the
-- schema must be able to attribute a proposal to the principal that created
-- it before the opt-in per-user mode can isolate members.
--
-- Nullable is deliberate: SQLite cannot add a NOT NULL column with a foreign
-- key to a populated table. Migration backfills every existing row to the
-- workspace owner; new writes always set the proposing user.
ALTER TABLE `proposals`
  ADD COLUMN `user_id` text REFERENCES `users`(`id`) ON DELETE CASCADE;
--> statement-breakpoint
UPDATE `proposals`
   SET `user_id` = (
     SELECT `id` FROM `users`
      WHERE `role` = 'owner' AND `deleted_at` IS NULL
      ORDER BY `created_at` ASC, `id` ASC LIMIT 1
   )
 WHERE `user_id` IS NULL;
--> statement-breakpoint
CREATE INDEX `proposals_user_status_expires_idx`
  ON `proposals` (`user_id`, `status`, `expires_at`);
