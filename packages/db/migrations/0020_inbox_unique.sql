-- Exactly one active Inbox per user.
--
-- Older databases could contain two `is_inbox = 1` rows (the bootstrap seed
-- plus a concurrent bootstrap). Keep the earliest row per user, reparent its
-- children, soft-delete the duplicates, then enforce the invariant with a
-- partial unique index. Identity collisions cannot abort the migration: an
-- inbox task whose CalDAV UID/href already exists in the keeper is unlinked
-- (`list_id = NULL`) and therefore falls back to the virtual Inbox.
CREATE TEMP TABLE IF NOT EXISTS `inbox_dedupe_map` (
  `duplicate_id` text PRIMARY KEY NOT NULL,
  `keeper_id` text NOT NULL,
  `user_id` text NOT NULL
);
--> statement-breakpoint
INSERT OR REPLACE INTO `inbox_dedupe_map` (`duplicate_id`, `keeper_id`, `user_id`)
WITH ranked AS (
  SELECT `id`, `user_id`,
         ROW_NUMBER() OVER (
           PARTITION BY `user_id`
           ORDER BY `created_at` ASC, `id` ASC
         ) AS `rn`
    FROM `lists`
   WHERE `is_inbox` = 1 AND `deleted_at` IS NULL
)
SELECT ranked.`id`, keeper.`id`, ranked.`user_id`
  FROM ranked
  JOIN ranked AS keeper
    ON keeper.`user_id` = ranked.`user_id` AND keeper.`rn` = 1
 WHERE ranked.`rn` > 1;
--> statement-breakpoint
UPDATE OR IGNORE `tasks`
   SET `list_id` = (
     SELECT `keeper_id` FROM `inbox_dedupe_map`
      WHERE `duplicate_id` = `tasks`.`list_id`
   )
 WHERE `list_id` IN (SELECT `duplicate_id` FROM `inbox_dedupe_map`);
--> statement-breakpoint
UPDATE `tasks`
   SET `list_id` = NULL
 WHERE `list_id` IN (SELECT `duplicate_id` FROM `inbox_dedupe_map`);
--> statement-breakpoint
UPDATE OR IGNORE `list_members`
   SET `list_id` = (
     SELECT `keeper_id` FROM `inbox_dedupe_map`
      WHERE `duplicate_id` = `list_members`.`list_id`
   )
 WHERE `list_id` IN (SELECT `duplicate_id` FROM `inbox_dedupe_map`);
--> statement-breakpoint
DELETE FROM `list_members`
 WHERE `list_id` IN (SELECT `duplicate_id` FROM `inbox_dedupe_map`);
--> statement-breakpoint
UPDATE `lists`
   SET `deleted_at` = COALESCE(
         `deleted_at`,
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       ),
       `is_inbox` = 0,
       `rev` = `rev` + 1,
       `updated_at` = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE `id` IN (SELECT `duplicate_id` FROM `inbox_dedupe_map`);
--> statement-breakpoint
DROP TABLE `inbox_dedupe_map`;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `lists_user_inbox_unique`
  ON `lists` (`user_id`)
  WHERE `is_inbox` = 1 AND `deleted_at` IS NULL;
