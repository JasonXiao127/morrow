/**
 * Canonical task row shape shared by REST, CalDAV, capture, the scheduler, the
 * agent store, and undo. Column names mirror `packages/db/src/schema.ts`.
 */
export interface TaskRow {
  id: string;
  user_id: string;
  list_id: string | null;
  title: string;
  notes: string | null;
  ical_uid: string | null;
  caldav_href: string | null;
  /** Optional in row literals; the DB column defaults to 0. */
  ical_sequence?: number;
  status: string;
  priority: number;
  due_at: string | null;
  due_date: string | null;
  all_day: number | boolean;
  timezone: string | null;
  remind_at: string | null;
  reminder_time_local: string | null;
  remind_offset_minutes: number | null;
  snoozed_until: string | null;
  dtstart_local: string | null;
  next_occurrence_at: string | null;
  next_occurrence_local: string | null;
  occurrence_seq: number;
  rrule: string | null;
  recurrence_until_utc: string | null;
  recurrence_until_date: string | null;
  recurrence_count: number | null;
  wkst: string | null;
  recurrence_mode: string;
  clamp_policy: string;
  series_ended_at: string | null;
  missed_count: number;
  completed_at: string | null;
  sort_key: string;
  created_by: string | null;
  updated_by: string | null;
  rev: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface TaskCompletionRow {
  id: string;
  task_id: string;
  occurrence_key: string;
  status: string;
  completed_at: string | null;
  source: string;
  rev: number;
  created_at: string;
  deleted_at: string | null;
}
