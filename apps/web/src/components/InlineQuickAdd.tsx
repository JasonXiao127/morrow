import { useEffect, useRef, useState } from "react";
import { CalendarDays, Bell, List as ListIcon, Plus, X } from "lucide-react";
import { captureApi, type ParsedCapture } from "@/api";
import { useAppData, useCreateTask } from "@/lib/queries";
import { scheduleFields, toDateTimeLocalInZone } from "@/lib/schedule";
import { listDisplayName, todayKeyInZone } from "@/lib/format";
import { uuidv7, cn } from "@/lib/utils";

const WEEKDAY_TEXT =
  /\b(?:sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r?s?(?:day)?)?|fri(?:day)?|sat(?:urday)?)\b/i;
const MONTH_TEXT =
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i;
const NUMERIC_DATE_TEXT =
  /\b(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\b/;

/**
 * Whether the capture text names its own date (or relative date). Those words
 * must outrank a page-provided `defaultDate` such as Today; a bare time should
 * stay on the current page's date.
 */
function hasExplicitDateText(raw: string): boolean {
  return (
    /\b(?:today|tonight|tomorrow)\b/i.test(raw) ||
    /\bnext\s+(?:week|month|year)\b/i.test(raw) ||
    /\bin\s+\d+\s*(?:days?|d|weeks?|w)\b/i.test(raw) ||
    // A relative minute/hour offset is an exact instant; re-anchoring it on
    // the default date would move it into the past across midnight.
    /\bin\s+\d+\s*(?:minutes?|mins?|m|hours?|hrs?|hr|h)\b/i.test(raw) ||
    WEEKDAY_TEXT.test(raw) ||
    MONTH_TEXT.test(raw) ||
    NUMERIC_DATE_TEXT.test(raw)
  );
}

/** Parsed clock time in the account zone, without the date. */
function parsedClockTime(
  parsed: ParsedCapture | null,
  timezone: string,
): string | null {
  // `dtstartLocal` is also set for all-day series (with a default 09:00
  // clock), so only a parsed dueAt proves the user typed a time.
  if (!parsed?.dueAt || parsed.allDay) return null;
  const local = toDateTimeLocalInZone(parsed.dueAt, timezone);
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(local) ? local.slice(11, 16) : null;
}

/**
 * Context-aware inline capture (v1.1).
 *
 * Sits at the top of Today/Upcoming/Inbox/List. The deterministic capture
 * parser supplies the title and any typed date/repeat; the chips apply an
 * explicit override in the account timezone. Offline creates flow through the
 * existing outbox (useCreateTask), so this adds no second write path.
 */
export function InlineQuickAdd({
  listId = null,
  defaultDate = null,
  showListChip = true,
  placeholder = "Add a reminder…",
  className,
  autoFocusKey = false,
}: {
  listId?: string | null;
  /** `YYYY-MM-DD` used when the user picks only a time. */
  defaultDate?: string | null;
  showListChip?: boolean;
  placeholder?: string;
  className?: string;
  autoFocusKey?: boolean;
}) {
  const { user, lists, settings } = useAppData();
  const timezone =
    user?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const defaultRemindTime =
    typeof settings["defaultRemindTime"] === "string" &&
    /^\d{2}:\d{2}/.test(settings["defaultRemindTime"])
      ? (settings["defaultRemindTime"] as string).slice(0, 5)
      : "09:00";
  const createTask = useCreateTask();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [title, setTitle] = useState("");
  // The default date is a fallback for a time-only entry, not a forced date:
  // typing "tomorrow" must still reach the capture parser unchanged.
  const [date, setDate] = useState<string>("");
  const [dateCleared, setDateCleared] = useState(false);
  const [time, setTime] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [selectedList, setSelectedList] = useState<string | null>(listId);
  const [chipsOpen, setChipsOpen] = useState<
    "date" | "remind" | "list" | null
  >(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedList(listId);
  }, [listId]);

  useEffect(() => {
    if (!autoFocusKey) return;
    const focus = () => inputRef.current?.focus();
    window.addEventListener("morrow:focus-quick-add", focus);
    return () => window.removeEventListener("morrow:focus-quick-add", focus);
  }, [autoFocusKey]);

  const resetSchedule = () => {
    setDate("");
    setDateCleared(false);
    setTime("");
    setChipsOpen(null);
    setError(null);
    // Keep the chosen list: continuous capture usually targets one list.
  };

  const submit = async () => {
    const raw = title.trim();
    if (!raw || submittingRef.current) return;
    // Claim the submission and clear the input before awaiting so a double
    // Enter cannot create two tasks and the next item can be typed while the
    // first request is still in flight.
    submittingRef.current = true;
    setSubmitting(true);
    setTitle("");
    setError(null);
    let parsed: ParsedCapture | null = null;
    try {
      parsed = await captureApi.parse(raw, timezone);
    } catch {
      parsed = null;
    }
    const parsedDate = parsed?.dueDate ? parsed.dueDate.slice(0, 10) : null;
    const explicitDate = hasExplicitDateText(raw);
    // A chip date wins. Without one, a date word in the text wins; otherwise
    // the page's default date (Today) anchors the initial occurrence.
    const fallbackDate =
      explicitDate || !defaultDate ? (parsedDate ?? defaultDate) : defaultDate;
    const chosenDate = date || (dateCleared ? null : fallbackDate);
    const recurrence = parsed?.rrule ?? null;
    // The parser rolls a time that already passed to tomorrow. On a page with
    // a default date, a time with no explicit date belongs to that date,
    // re-resolved in the account timezone.
    const parsedTime =
      !date && !time && !dateCleared && !explicitDate && defaultDate
        ? parsedClockTime(parsed, timezone)
        : null;

    let schedule: ReturnType<typeof scheduleFields>;
    if (time) {
      schedule = scheduleFields({
        dateTimeLocal: `${chosenDate || todayKeyInZone(timezone)}T${time}`,
        allDay: false,
        rrule: recurrence,
        timezone,
      });
    } else if (date) {
      schedule = scheduleFields({
        dateLocal: date,
        allDay: true,
        rrule: recurrence,
        timezone,
      });
    } else if (parsedTime && defaultDate) {
      schedule = scheduleFields({
        dateTimeLocal: `${defaultDate}T${parsedTime}`,
        allDay: false,
        rrule: recurrence,
        timezone,
      });
    } else if (!dateCleared && (parsed?.dueDate || parsed?.dueAt)) {
      // Preserve exactly what the parser understood when no chip overrides it.
      schedule = {
        dueAt: parsed.dueAt ?? null,
        dueDate: parsed.dueDate ? parsed.dueDate.slice(0, 10) : null,
        allDay: Boolean(parsed.allDay || (parsed.dueDate && !parsed.dueAt)),
        timezone: parsed.timezone ?? timezone,
        rrule: parsed.rrule ?? null,
        dtstartLocal: parsed.dtstartLocal ?? null,
      };
    } else {
      schedule = scheduleFields({ timezone });
    }

    try {
      await createTask.mutateAsync({
        id: uuidv7(),
        title: parsed?.title?.trim() || raw,
        listId: selectedList ?? null,
        ...schedule,
      });
      resetSchedule();
    } catch (submitError) {
      // Keep anything the user typed while the request was in flight; only
      // put the failed title back into an otherwise empty input.
      setTitle((current) => (current.trim() ? current : raw));
      setError(
        submitError instanceof Error ? submitError.message : "Could not add it.",
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <form
      className={cn(
        "rounded-lg border border-hairline bg-surface/70 p-1.5 transition-colors focus-within:border-hairline-strong focus-within:bg-surface",
        className,
      )}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      aria-label="Quick add"
    >
      <div className="flex items-center gap-2">
        <Plus className="ml-2 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
        <input
          ref={inputRef}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder={placeholder}
          aria-label="Quick add title"
          className="min-h-11 min-w-0 flex-1 bg-transparent px-1 text-15 text-ink outline-none placeholder:text-faint"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              inputRef.current?.blur();
              setChipsOpen(null);
            }
          }}
          data-quick-add
        />
        <button
          type="submit"
          className="btn btn-primary min-h-9 px-3 text-12"
          disabled={submitting || createTask.isPending || !title.trim()}
          aria-busy={submitting || createTask.isPending}
        >
          {submitting || createTask.isPending ? "Adding…" : "Add"}
        </button>
      </div>

      <div className="mt-1 flex flex-wrap items-center gap-1 px-1 pb-0.5">
        <button
          type="button"
          className={cn("chip", date && "chip-active")}
          aria-expanded={chipsOpen === "date"}
          onClick={() => setChipsOpen(chipsOpen === "date" ? null : "date")}
        >
          <CalendarDays className="h-3.5 w-3.5" aria-hidden="true" />
          {date ||
            (defaultDate && defaultDate === todayKeyInZone(timezone)
              ? "Today"
              : "Date")}
        </button>
        <button
          type="button"
          className={cn("chip", time && "chip-active")}
          aria-expanded={chipsOpen === "remind"}
          onClick={() => setChipsOpen(chipsOpen === "remind" ? null : "remind")}
        >
          <Bell className="h-3.5 w-3.5" aria-hidden="true" />
          {time || "Remind"}
        </button>
        {showListChip ? (
          <button
            type="button"
            className={cn("chip", selectedList && "chip-active")}
            aria-expanded={chipsOpen === "list"}
            onClick={() => setChipsOpen(chipsOpen === "list" ? null : "list")}
          >
            <ListIcon className="h-3.5 w-3.5" aria-hidden="true" />
            {selectedList
              ? (listDisplayName(
                  lists.find((list) => list.id === selectedList) ?? {
                    id: selectedList,
                    name: "List",
                  },
                ) || "List")
              : "List"}
          </button>
        ) : null}
        {date || time || selectedList ? (
          <button
            type="button"
            className="chip text-faint"
            onClick={() => {
              setDate("");
              setDateCleared(false);
              setTime("");
              setSelectedList(listId);
            }}
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" /> Clear
          </button>
        ) : null}
      </div>

      {chipsOpen === "date" ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-hairline px-2 py-2">
          <input
            type="date"
            className="input min-h-10 w-auto flex-1 text-13"
            value={date}
            onChange={(event) => {
              setDate(event.target.value);
              setDateCleared(false);
            }}
            aria-label="Due date"
          />
          <button
            type="button"
            className="btn btn-ghost min-h-10 px-2 text-12"
            onClick={() => {
              setDate(todayKeyInZone(timezone));
              setDateCleared(false);
            }}
          >
            Today
          </button>
          <button
            type="button"
            className="btn btn-ghost min-h-10 px-2 text-12"
            onClick={() => {
              setDate("");
              setDateCleared(true);
            }}
          >
            No date
          </button>
        </div>
      ) : null}

      {chipsOpen === "remind" ? (
        <div className="flex items-center gap-2 border-t border-hairline px-2 py-2">
          <input
            type="time"
            className="input min-h-10 w-auto flex-1 text-13"
            value={time}
            onChange={(event) => setTime(event.target.value)}
            aria-label="Reminder time"
          />
          <button
            type="button"
            className="btn btn-ghost min-h-10 px-2 text-12"
            onClick={() => setTime(defaultRemindTime)}
          >
            {defaultRemindTime}
          </button>
          <button
            type="button"
            className="btn btn-ghost min-h-10 px-2 text-12"
            onClick={() => setTime("")}
          >
            Clear
          </button>
        </div>
      ) : null}

      {chipsOpen === "list" && showListChip ? (
        <div className="border-t border-hairline px-2 py-2">
          <select
            className="select min-h-10 text-13"
            value={selectedList ?? ""}
            onChange={(event) =>
              setSelectedList(event.target.value || null)
            }
            aria-label="List"
          >
            <option value="">Inbox (no list)</option>
            {lists.map((list) => (
              <option key={list.id} value={list.id}>
                {listDisplayName(list)}
                {list.mode === "checklist" ? " · checklist" : ""}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="px-2 pb-1 text-12 text-danger">
          {error}
        </p>
      ) : null}
    </form>
  );
}
