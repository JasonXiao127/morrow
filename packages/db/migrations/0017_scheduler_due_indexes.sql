-- Scheduler due-scan coverage (0017).
--
-- `selectDueTasks` runs every 15s and ORs six due sources. Without an index
-- for the all-day and legacy-rrule arms, SQLite's OR planner falls back to a
-- full table scan and the two wall-date branches can fill the LIMIT before a
-- timed reminder is seen. Partial indexes keep the scan proportional to open,
-- live tasks and match the query's own predicates.
CREATE INDEX `tasks_snoozed_until_idx`
  ON `tasks` (`snoozed_until`)
  WHERE `deleted_at` IS NULL
    AND `status` = 'open'
    AND `snoozed_until` IS NOT NULL;--> statement-breakpoint

CREATE INDEX `tasks_due_date_idx`
  ON `tasks` (`due_date`)
  WHERE `deleted_at` IS NULL
    AND `status` = 'open'
    AND `all_day` = 1
    AND `due_date` IS NOT NULL;--> statement-breakpoint

CREATE INDEX `tasks_next_occurrence_local_idx`
  ON `tasks` (`next_occurrence_local`)
  WHERE `deleted_at` IS NULL
    AND `status` = 'open'
    AND `rrule` IS NOT NULL
    AND `next_occurrence_at` IS NULL
    AND `next_occurrence_local` IS NOT NULL;
