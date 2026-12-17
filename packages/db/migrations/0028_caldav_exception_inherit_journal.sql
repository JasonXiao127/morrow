-- CalDAV sync: recurrence exceptions inherit base fields (summary, notes,
-- priority, timing, timezone, reminders, SEQUENCE, tags, attachments), so
-- changing any of those changes the exception resource representation/ETag.
-- Journal every live exception alongside the base task/tag-link/attachment
-- change so incremental sync-collection delivers the override update too.
CREATE TRIGGER `tasks_caldav_exception_inherit`
AFTER UPDATE ON `tasks`
WHEN NEW.`deleted_at` IS NULL AND OLD.`deleted_at` IS NULL AND (
  OLD.`ical_uid` IS NOT NEW.`ical_uid`
  OR OLD.`ical_sequence` IS NOT NEW.`ical_sequence`
  OR OLD.`title` IS NOT NEW.`title`
  OR OLD.`notes` IS NOT NEW.`notes`
  OR OLD.`status` IS NOT NEW.`status`
  OR OLD.`priority` IS NOT NEW.`priority`
  OR OLD.`due_at` IS NOT NEW.`due_at`
  OR OLD.`due_date` IS NOT NEW.`due_date`
  OR OLD.`all_day` IS NOT NEW.`all_day`
  OR OLD.`timezone` IS NOT NEW.`timezone`
  OR OLD.`remind_at` IS NOT NEW.`remind_at`
  OR OLD.`reminder_time_local` IS NOT NEW.`reminder_time_local`
  OR OLD.`remind_offset_minutes` IS NOT NEW.`remind_offset_minutes`
  OR OLD.`dtstart_local` IS NOT NEW.`dtstart_local`
  OR OLD.`rrule` IS NOT NEW.`rrule`
  OR OLD.`recurrence_until_utc` IS NOT NEW.`recurrence_until_utc`
  OR OLD.`recurrence_until_date` IS NOT NEW.`recurrence_until_date`
  OR OLD.`recurrence_count` IS NOT NEW.`recurrence_count`
  OR OLD.`wkst` IS NOT NEW.`wkst`
  OR OLD.`recurrence_mode` IS NOT NEW.`recurrence_mode`
  OR OLD.`clamp_policy` IS NOT NEW.`clamp_policy`
  OR OLD.`series_ended_at` IS NOT NEW.`series_ended_at`
  OR OLD.`completed_at` IS NOT NEW.`completed_at`
)
BEGIN
	INSERT INTO `caldav_changes` (`collection`, `user_id`, `task_id`, `href`, `change_type`, `changed_at`, `exception_id`)
	SELECT
	  CASE
	    WHEN NEW.`list_id` IS NULL THEN 'inbox'
	    WHEN EXISTS (
	      SELECT 1 FROM `lists` l
	       WHERE l.`id` = NEW.`list_id` AND l.`is_inbox` = 1
	         AND l.`user_id` = NEW.`user_id`
	    ) THEN 'inbox'
	    ELSE NEW.`list_id`
	  END,
	  NEW.`user_id`, NEW.`id`, e.`caldav_href`, 'update', NEW.`updated_at`, e.`id`
	  FROM `task_recurrence_exceptions` e
	 WHERE e.`task_id` = NEW.`id` AND e.`deleted_at` IS NULL;
END;
--> statement-breakpoint
CREATE TRIGGER `tags_caldav_exceptions_update`
AFTER UPDATE OF `name`, `deleted_at` ON `tags`
BEGIN
	INSERT INTO `caldav_changes` (`collection`, `user_id`, `task_id`, `href`, `change_type`, `changed_at`, `exception_id`)
	SELECT
	  CASE
	    WHEN t.`list_id` IS NULL THEN 'inbox'
	    WHEN EXISTS (
	      SELECT 1 FROM `lists` l
	       WHERE l.`id` = t.`list_id` AND l.`is_inbox` = 1
	         AND l.`user_id` = t.`user_id`
	    ) THEN 'inbox'
	    ELSE t.`list_id`
	  END,
	  t.`user_id`, t.`id`, e.`caldav_href`, 'update', NEW.`updated_at`, e.`id`
	  FROM `task_tags` tt
	  JOIN `tasks` t ON t.`id` = tt.`task_id` AND t.`deleted_at` IS NULL
	  JOIN `task_recurrence_exceptions` e
	    ON e.`task_id` = t.`id` AND e.`deleted_at` IS NULL
	 WHERE tt.`tag_id` = NEW.`id`;
END;
--> statement-breakpoint
CREATE TRIGGER `task_tags_caldav_exceptions_insert`
AFTER INSERT ON `task_tags`
BEGIN
	INSERT INTO `caldav_changes` (`collection`, `user_id`, `task_id`, `href`, `change_type`, `changed_at`, `exception_id`)
	SELECT
	  CASE
	    WHEN t.`list_id` IS NULL THEN 'inbox'
	    WHEN EXISTS (
	      SELECT 1 FROM `lists` l
	       WHERE l.`id` = t.`list_id` AND l.`is_inbox` = 1
	         AND l.`user_id` = t.`user_id`
	    ) THEN 'inbox'
	    ELSE t.`list_id`
	  END,
	  t.`user_id`, t.`id`, e.`caldav_href`, 'update', t.`updated_at`, e.`id`
	  FROM `tasks` t
	  JOIN `task_recurrence_exceptions` e
	    ON e.`task_id` = t.`id` AND e.`deleted_at` IS NULL
	 WHERE t.`id` = NEW.`task_id` AND t.`deleted_at` IS NULL;
END;
--> statement-breakpoint
CREATE TRIGGER `task_tags_caldav_exceptions_delete`
AFTER DELETE ON `task_tags`
BEGIN
	INSERT INTO `caldav_changes` (`collection`, `user_id`, `task_id`, `href`, `change_type`, `changed_at`, `exception_id`)
	SELECT
	  CASE
	    WHEN t.`list_id` IS NULL THEN 'inbox'
	    WHEN EXISTS (
	      SELECT 1 FROM `lists` l
	       WHERE l.`id` = t.`list_id` AND l.`is_inbox` = 1
	         AND l.`user_id` = t.`user_id`
	    ) THEN 'inbox'
	    ELSE t.`list_id`
	  END,
	  t.`user_id`, t.`id`, e.`caldav_href`, 'update', t.`updated_at`, e.`id`
	  FROM `tasks` t
	  JOIN `task_recurrence_exceptions` e
	    ON e.`task_id` = t.`id` AND e.`deleted_at` IS NULL
	 WHERE t.`id` = OLD.`task_id` AND t.`deleted_at` IS NULL;
END;
--> statement-breakpoint
CREATE TRIGGER `attachments_caldav_exceptions_insert`
AFTER INSERT ON `attachments`
BEGIN
	INSERT INTO `caldav_changes` (`collection`, `user_id`, `task_id`, `href`, `change_type`, `changed_at`, `exception_id`)
	SELECT
	  CASE
	    WHEN t.`list_id` IS NULL THEN 'inbox'
	    WHEN EXISTS (
	      SELECT 1 FROM `lists` l
	       WHERE l.`id` = t.`list_id` AND l.`is_inbox` = 1
	         AND l.`user_id` = t.`user_id`
	    ) THEN 'inbox'
	    ELSE t.`list_id`
	  END,
	  t.`user_id`, t.`id`, e.`caldav_href`, 'update', NEW.`created_at`, e.`id`
	  FROM `tasks` t
	  JOIN `task_recurrence_exceptions` e
	    ON e.`task_id` = t.`id` AND e.`deleted_at` IS NULL
	 WHERE t.`id` = NEW.`task_id` AND t.`deleted_at` IS NULL;
END;
--> statement-breakpoint
CREATE TRIGGER `attachments_caldav_exceptions_update`
AFTER UPDATE OF `deleted_at` ON `attachments`
BEGIN
	INSERT INTO `caldav_changes` (`collection`, `user_id`, `task_id`, `href`, `change_type`, `changed_at`, `exception_id`)
	SELECT
	  CASE
	    WHEN t.`list_id` IS NULL THEN 'inbox'
	    WHEN EXISTS (
	      SELECT 1 FROM `lists` l
	       WHERE l.`id` = t.`list_id` AND l.`is_inbox` = 1
	         AND l.`user_id` = t.`user_id`
	    ) THEN 'inbox'
	    ELSE t.`list_id`
	  END,
	  t.`user_id`, t.`id`, e.`caldav_href`, 'update',
	  COALESCE(NEW.`deleted_at`, NEW.`created_at`), e.`id`
	  FROM `tasks` t
	  JOIN `task_recurrence_exceptions` e
	    ON e.`task_id` = t.`id` AND e.`deleted_at` IS NULL
	 WHERE t.`id` = NEW.`task_id` AND t.`deleted_at` IS NULL;
END;
