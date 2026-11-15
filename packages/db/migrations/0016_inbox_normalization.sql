-- The bootstrap seed created the Inbox list with is_inbox = 0, so CalDAV
-- advertised a second inbox collection alongside the virtual one. Normalise the
-- seeded row (per user, exactly one candidate: their oldest list, named Inbox,
-- while they have no inbox yet). Forward-only and idempotent: a second run
-- matches nothing because is_inbox is already 1.
UPDATE `lists`
   SET `is_inbox` = 1,
       `rev` = `rev` + 1
 WHERE `is_inbox` = 0
   AND `deleted_at` IS NULL
   AND `name` = 'Inbox'
   AND `id` = (
     SELECT `l2`.`id` FROM `lists` `l2`
      WHERE `l2`.`user_id` = `lists`.`user_id`
        AND `l2`.`deleted_at` IS NULL
      ORDER BY `l2`.`created_at` ASC, `l2`.`id` ASC
      LIMIT 1
   )
   AND NOT EXISTS (
     SELECT 1 FROM `lists` `l3`
      WHERE `l3`.`user_id` = `lists`.`user_id`
        AND `l3`.`is_inbox` = 1
        AND `l3`.`deleted_at` IS NULL
   );
