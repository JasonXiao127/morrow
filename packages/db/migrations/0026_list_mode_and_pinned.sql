-- v1.1 first-class lists: presentation mode and rail pinning.
--
-- `mode` switches the list page between ordinary reminder rows (`tasks`) and
-- a compact checklist with a checked accordion. `pinned` controls whether the
-- list appears in the desktop utility rail. Both are forward-only additions;
-- existing lists default to the behaviour they had before v1.1.
ALTER TABLE `lists`
  ADD COLUMN `mode` text NOT NULL DEFAULT 'tasks'
  CHECK (`mode` in ('tasks', 'checklist'));
--> statement-breakpoint
ALTER TABLE `lists`
  ADD COLUMN `pinned` integer NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE INDEX `lists_user_pinned_idx`
  ON `lists` (`user_id`, `pinned`)
  WHERE `deleted_at` IS NULL;
