-- Per-user CalDAV collection slugs (ADR-03).
--
-- REST-created lists historically used UUID ids as the CalDAV path segment.
-- Slug-named lists (created via MKCALENDAR) embedded that slug in lists.id,
-- which made the id itself a cross-account probe surface. Keep lists.id
-- untouched; expose a nullable slug instead and enforce uniqueness per user
-- among live rows.
ALTER TABLE `lists` ADD COLUMN `caldav_slug` text;
--> statement-breakpoint
-- Backfill only pre-existing non-UUID ids: URL compatibility is preserved and
-- those rows keep their current path segment.
UPDATE `lists`
   SET `caldav_slug` = `id`
 WHERE `caldav_slug` IS NULL
   AND NOT (
     length(`id`) = 36
     AND substr(`id`, 9, 1) = '-'
     AND substr(`id`, 14, 1) = '-'
     AND substr(`id`, 19, 1) = '-'
     AND substr(`id`, 24, 1) = '-'
   );
--> statement-breakpoint
CREATE UNIQUE INDEX `lists_user_caldav_slug_unique`
  ON `lists` (`user_id`, `caldav_slug`)
  WHERE `caldav_slug` IS NOT NULL AND `deleted_at` IS NULL;
