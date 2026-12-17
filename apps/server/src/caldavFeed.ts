/**
 * Read-only iCalendar subscription feeds (VEVENT and the shared serializer
 * helpers used by the /api/calendar.ics route).
 */
import {
  escapeIcs,
  foldLine,
  icsDate,
  icsUtc,
} from "./caldavVtodo.js";
import { PRODID, type CalTask } from "./caldavCore.js";

// ---------------------------------------------------------------------------
// VEVENT subscription feed (kept byte-compatible with the pre-Round-4 feed)
// ---------------------------------------------------------------------------

function taskToEvent(task: CalTask): string {
  const uid = `${task.id}@morrow`;
  const lines = [
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${icsUtc(task.updated_at)}`,
    `LAST-MODIFIED:${icsUtc(task.updated_at)}`,
    `SUMMARY:${escapeIcs(task.title)}`,
  ];
  if (task.notes) lines.push(`DESCRIPTION:${escapeIcs(task.notes)}`);
  const allDay = task.all_day === 1;
  const dtstart = allDay
    ? task.due_date
    : task.dtstart_local && task.rrule
      ? null
      : task.due_at;
  if (allDay && task.due_date) {
    lines.push(`DTSTART;VALUE=DATE:${icsDate(task.due_date.slice(0, 10))}`);
    lines.push(
      `DTEND;VALUE=DATE:${icsDate(
        new Date(Date.parse(`${task.due_date.slice(0, 10)}T00:00:00Z`) + 86400000)
          .toISOString()
          .slice(0, 10),
      )}`,
    );
  } else if (dtstart) {
    lines.push(`DTSTART:${icsUtc(dtstart)}`);
    lines.push(
      `DTEND:${icsUtc(new Date(Date.parse(dtstart) + 60 * 60 * 1000).toISOString())}`,
    );
  } else if (task.rrule && task.dtstart_local) {
    // Recurring wall-time series without a concrete due field: emit the
    // floating local start and let RRULE carry the repetition.
    lines.push(`DTSTART:${task.dtstart_local.replace(/[-:]/g, "").replace("T", "T")}`);
  }
  if (task.rrule) {
    const rule = task.rrule.replace(/^RRULE:/i, "");
    const extra = [
      rule,
      task.recurrence_count ? `COUNT=${task.recurrence_count}` : null,
      task.recurrence_until_utc
        ? `UNTIL=${icsUtc(task.recurrence_until_utc)}`
        : task.recurrence_until_date
          ? `UNTIL=${icsDate(task.recurrence_until_date.slice(0, 10))}`
          : null,
    ]
      .filter(Boolean)
      .join(";");
    lines.push(`RRULE:${extra}`);
  }
  if (task.status === "done") {
    lines.push("STATUS:COMPLETED");
    if (task.completed_at) lines.push(`COMPLETED:${icsUtc(task.completed_at)}`);
  } else if (task.status === "cancelled") {
    lines.push("STATUS:CANCELLED");
  }
  if (task.priority >= 3) lines.push(`PRIORITY:${task.priority === 4 ? 1 : 5}`);
  if (task.remind_offset_minutes != null) {
    const minutes = Math.abs(task.remind_offset_minutes);
    lines.push("BEGIN:VALARM");
    lines.push("ACTION:DISPLAY");
    lines.push(`DESCRIPTION:${escapeIcs(task.title)}`);
    lines.push(
      `TRIGGER:${task.remind_offset_minutes <= 0 ? "-" : "+"}PT${minutes}M`,
    );
    lines.push("END:VALARM");
  }
  lines.push("END:VEVENT");
  return lines.map(foldLine).join("\r\n");
}

export function calendarForTasks(tasks: CalTask[], name = "Morrow"): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${PRODID}`,
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeIcs(name)}`,
    ...tasks.map(taskToEvent),
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}
