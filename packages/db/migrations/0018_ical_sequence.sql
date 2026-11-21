-- iCalendar SEQUENCE is not the server revision (0018).
--
-- `rev` is the ETag revision: every REST edit bumps it. CalDAV SEQUENCE is the
-- client's own change counter and must start at 0. The two were conflated
-- (`SEQUENCE:max(1, rev)`), so an in-app edit changed the sequence a client
-- saw without a client edit, and a stale PUT could not be distinguished from
-- an equal one. Store the client value separately.
ALTER TABLE `tasks`
  ADD COLUMN `ical_sequence` integer DEFAULT 0 NOT NULL;--> statement-breakpoint

ALTER TABLE `task_recurrence_exceptions`
  ADD COLUMN `ical_sequence` integer DEFAULT 0 NOT NULL;--> statement-breakpoint

-- Existing CalDAV resources last advertised `max(1, rev)`. Seed that value so
-- the next sync sees no jump; objects never exposed through CalDAV start at 0.
UPDATE `tasks`
   SET `ical_sequence` = MAX(1, `rev`)
 WHERE `ical_uid` IS NOT NULL OR `caldav_href` IS NOT NULL;--> statement-breakpoint

UPDATE `task_recurrence_exceptions`
   SET `ical_sequence` = MAX(1, `rev`);
