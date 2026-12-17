/**
 * Shared CalDAV core types, constants, and small path/time helpers.
 *
 * Split out of caldav.ts as a move-only refactor; caldav.ts stays the public
 * route facade and re-exports its existing public surface.
 */
import { wallDateTimeInZone } from "@morrow/shared";
import type { CalDavTask } from "./caldavVtodo.js";

export const CALDAV_CALENDARS = "/caldav/calendars/";
export const PRODID = "-//Morrow//Reminders//EN";

export interface CalendarUser {
  id: string;
  username: string;
  timezone: string;
}

/** A task row plus the fields the collection layer needs (serializer ignores them). */
export type CalTask = CalDavTask & {
  user_id: string;
  list_id: string | null;
};

export interface CalDavCollection {
  /** URL/key component: CalDAV slug when present, otherwise the list id. */
  key: string;
  /** Change-journal key: always the physical list id, or inbox/morrow. */
  journalKey: string;
  path: string;
  name: string;
  color: string | null;
  kind: "all" | "inbox" | "list";
  listId: string | null;
  ownerId: string;
  shared: boolean;
  viewerId: string;
}

export interface CalDavExceptionRow {
  id: string;
  task_id: string;
  user_id: string;
  recurrence_id: string;
  caldav_href: string;
  ical_sequence: number;
  patch_json: string;
  status: string | null;
  completed_at: string | null;
  ical_extra_json: string | null;
  rev: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export function collectionPath(key: string): string {
  return `${CALDAV_CALENDARS}${key}/`;
}

export function wallFor(instant: string, tz: string): string {
  try {
    return wallDateTimeInZone(new Date(instant), tz);
  } catch {
    return instant.slice(0, 19);
  }
}
