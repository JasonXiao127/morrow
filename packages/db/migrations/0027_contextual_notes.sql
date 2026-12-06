-- v1.1 contextual notes: list header notes, manual rail order, and one daily
-- note per user/day.
--
-- `lists.pinned_order` is a nullable manual position for the utility rail;
-- `header_note`/`header_note_collapsed` hold the optional list-level scratchpad.
-- `daily_notes` is keyed by (user_id, date) so autosave is a single upsert and
-- empty notes are deleted rather than kept as blank rows.
ALTER TABLE `lists` ADD COLUMN `pinned_order` integer;
--> statement-breakpoint
ALTER TABLE `lists` ADD COLUMN `header_note` text;
--> statement-breakpoint
ALTER TABLE `lists` ADD COLUMN `header_note_collapsed` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TABLE `daily_notes` (
  `user_id` text NOT NULL,
  `date` text NOT NULL,
  `content` text DEFAULT '' NOT NULL,
  `rev` integer DEFAULT 1 NOT NULL,
  `created_at` text NOT NULL,
  `updated_at` text NOT NULL,
  CONSTRAINT "daily_notes_user_id_users_id_fk" FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE cascade,
  PRIMARY KEY (`user_id`, `date`),
  CONSTRAINT "daily_notes_rev_check" CHECK (`rev` >= 1)
);
