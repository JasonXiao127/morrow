import { useEffect, useRef, useState } from "react";
import {
  CalendarDays,
  Bell,
  FileText,
  List as ListIcon,
  Plus,
  X,
} from "lucide-react";
import { captureApi, type ParsedCapture, type TaskList } from "@/api";
import { useAppData, useCreateTask } from "@/lib/queries";
import { scheduleFields } from "@/lib/schedule";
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

/**
 * Resolve a parsed `@list` marker to a list id, mirroring CaptureSheet:
 * an explicit parsed `listId` wins, otherwise match the display name
 * case-insensitively. Unknown names resolve to null (create unfiled; the
 * parser has already stripped `@name` from the title).
 */
function resolveParsedListId(
  parsed: ParsedCapture | null,
  lists: TaskList[],
): string | null {
  if (!parsed) return null;
  if (parsed.listId) return parsed.listId;
  const name = parsed.listName?.trim().toLowerCase();
  if (!name) return null;
  return (
    lists.find(
      (list) => listDisplayName(list).trim().toLowerCase() === name,
    )?.id ?? null
  );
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
  autoFocusOnMount = false,
  onDismiss,
}: {
  listId?: string | null;
  /** `YYYY-MM-DD` used when the user picks only a time. */
  defaultDate?: string | null;
  showListChip?: boolean;
  placeholder?: string;
  className?: string;
  autoFocusKey?: boolean;
  autoFocusOnMount?: boolean;
  /** Called when Esc or an empty blur collapses a transient composer. */
  onDismiss?: () => void;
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
  // True once the user picks a list (or Inbox) in the chip; like
  // CaptureSheet's `manualList`, that explicit choice outranks a parsed
  // `@list` marker for this submission.
  const [listManuallySet, setListManuallySet] = useState(false);
  const [chipsOpen, setChipsOpen] = useState<
    "date" | "remind" | "list" | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [note, setNote] = useState("");
  const noteRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setSelectedList(listId);
    setListManuallySet(false);
  }, [listId]);

  useEffect(() => {
    if (!autoFocusKey) return;
    const focus = () => inputRef.current?.focus();
    window.addEventListener("morrow:focus-quick-add", focus);
    return () => window.removeEventListener("morrow:focus-quick-add", focus);
  }, [autoFocusKey]);

  useEffect(() => {
    if (!autoFocusOnMount) return;
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, [autoFocusOnMount]);

  interface QuickAddSnapshot {
    note: string;
    date: string;
    dateCleared: boolean;
    time: string;
    selectedList: string | null;
    listManuallySet: boolean;
    chipsOpen: "date" | "remind" | "list" | null;
    notesOpen: boolean;
  }

  const resetSchedule = (snapshot?: QuickAddSnapshot) => {
    setError(null);
    if (!snapshot) {
      setDate("");
      setDateCleared(false);
      setTime("");
      setChipsOpen(null);
      setNotesOpen(false);
      setNote("");
      // Keep the chosen list: continuous capture usually targets one list.
      return;
    }
    // Only reset fields the user did not touch while this submission was in
    // flight. Functional updates compare against the snapshot taken at
    // submit start, so a note/date/time edited for the *next* item survives
    // this item's success cleanup instead of being silently cleared. The
    // chosen list is kept either way (continuous capture targets one list),
    // so a list edited during flight is likewise preserved.
    setDate((current) => (current === snapshot.date ? "" : current));
    setDateCleared((current) =>
      current === snapshot.dateCleared ? false : current,
    );
    setTime((current) => (current === snapshot.time ? "" : current));
    setChipsOpen((current) =>
      current === snapshot.chipsOpen ? null : current,
    );
    setNotesOpen((current) =>
      current === snapshot.notesOpen ? false : current,
    );
    setNote((current) => (current === snapshot.note ? "" : current));
  };

  const isEmptyDraft = () =>
    !title.trim() && !note.trim() && !date && !time;

  const collapse = () => {
    setChipsOpen(null);
    setNotesOpen(false);
    setExpanded(false);
    inputRef.current?.blur();
    if (onDismiss && isEmptyDraft()) onDismiss();
  };

  const submit = async () => {
    const raw = title.trim();
    if (!raw || submittingRef.current) return;
    // Snapshot every schedule field this submission owns. The submitted task
    // is built from the snapshot, and resetSchedule(snapshot) on success
    // only clears fields still equal to it — edits made for the next item
    // while this one is in flight are preserved. (Title already behaved
    // this way: cleared up front, never touched by the success path.)
    const snapshot: QuickAddSnapshot = {
      note,
      date,
      dateCleared,
      time,
      selectedList,
      listManuallySet,
      chipsOpen,
      notesOpen,
    };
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
    const chosenDate =
      snapshot.date || (snapshot.dateCleared ? null : fallbackDate);
    const recurrence = parsed?.rrule ?? null;
    // A parsed absolute instant (dueAt) already encodes the parser's
    // today/tomorrow roll for a time-only phrase ("at midnight" after
    // midnight has passed resolves to tomorrow 00:00). It must win over
    // the page `defaultDate` anchoring below — re-anchoring its clock time
    // on `defaultDate` would move it into the past. The G1 all-day anchor
    // further down applies only when the parse yields no absolute instant
    // and no parsed date. (CaptureSheet preserves parsed.dueAt the same
    // way.)
    const parsedListId = resolveParsedListId(parsed, lists);
    const effectiveListId =
      snapshot.selectedList ?? (snapshot.listManuallySet ? null : parsedListId);

    let schedule: ReturnType<typeof scheduleFields>;
    if (snapshot.time) {
      schedule = scheduleFields({
        dateTimeLocal: `${chosenDate || todayKeyInZone(timezone)}T${snapshot.time}`,
        allDay: false,
        rrule: recurrence,
        timezone,
      });
    } else if (snapshot.date) {
      schedule = scheduleFields({
        dateLocal: snapshot.date,
        allDay: true,
        rrule: recurrence,
        timezone,
      });
    } else if (!snapshot.dateCleared && (parsed?.dueDate || parsed?.dueAt)) {
      // Preserve exactly what the parser understood when no chip overrides it.
      // All-day parses omit `timezone` like scheduleFields does: the server
      // stores null and inherits the account zone, so a later account
      // timezone change rebases the wall date instead of pinning the task
      // to the creation zone. Timed parses keep an explicit timezone.
      const preservedAllDay = Boolean(parsed.dueDate && !parsed.dueAt);
      schedule = {
        dueAt: parsed.dueAt ?? null,
        dueDate: parsed.dueDate ? parsed.dueDate.slice(0, 10) : null,
        allDay: Boolean(parsed.allDay || preservedAllDay),
        ...(preservedAllDay
          ? {}
          : { timezone: parsed.timezone ?? timezone }),
        rrule: parsed.rrule ?? null,
        dtstartLocal: parsed.dtstartLocal ?? null,
      };
    } else if (
      defaultDate &&
      !snapshot.dateCleared &&
      !explicitDate &&
      !parsed?.dueDate &&
      !parsed?.dueAt
    ) {
      // Plain title on a dated page (Today/Day/Upcoming): the page date is
      // the schedule, matching the "for today / for <date>" placeholder. An
      // explicit parsed date/time (handled above) and the "No date" chip
      // (`dateCleared`) remain the escape hatches; undated pages
      // (Inbox/List, `defaultDate` null) never reach this branch.
      schedule = scheduleFields({
        dateLocal: defaultDate,
        allDay: true,
        rrule: recurrence,
        timezone,
      });
    } else {
      schedule = scheduleFields({ timezone });
    }

    try {
      await createTask.mutateAsync({
        id: uuidv7(),
        title: parsed?.title?.trim() || raw,
        notes: snapshot.note.trim() ? snapshot.note : null,
        listId: effectiveListId ?? null,
        // `#p1`–`#p4` from the capture text (#p1 = most urgent). Absent/null
        // keeps the server default (0) instead of forcing a value.
        priority: parsed?.priority ?? undefined,
        // Parser reminder offset (`remind me 15m before` → -15). Sent as a
        // relative offset only — no parsed absolute `remindAt` — so the
        // server derives `dueAt + offset` for the (possibly chip-adjusted)
        // due instant with no double-shift, and recurrence re-arming keeps
        // the offset for later occurrences.
        ...(parsed?.remindOffsetMinutes != null
          ? { remindOffsetMinutes: parsed.remindOffsetMinutes }
          : {}),
        ...schedule,
      });
      resetSchedule(snapshot);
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
        "input-shell rounded-lg border px-1.5 py-0.5 transition-all duration-150",
        expanded
          ? "border-solid border-accent/60 bg-raised py-1.5 shadow-sm"
          : "border-dashed border-hairline-strong/80 bg-surface/40 hover:border-hairline-strong hover:bg-surface/75",
        className,
      )}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      onFocusCapture={() => setExpanded(true)}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
          return;
        }
        if (isEmptyDraft()) {
          setExpanded(false);
          setChipsOpen(null);
          setNotesOpen(false);
          onDismiss?.();
        }
      }}
      aria-label="Quick add"
    >
      <div className="flex items-center gap-2">
        <Plus className="ml-2 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
        <input
          ref={inputRef}
          value={title}
          onChange={(event) => {
            setTitle(event.target.value);
            setExpanded(true);
          }}
          placeholder={placeholder}
          aria-label="Quick add title"
          className="min-h-11 min-w-0 flex-1 bg-transparent px-1 text-15 text-ink outline-none placeholder:text-faint"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              collapse();
            }
          }}
          data-quick-add
        />
        {expanded ? (
          <button
            type="submit"
            className="quick-add-submit-btn btn btn-primary min-h-9 px-3 text-12"
            disabled={submitting || createTask.isPending || !title.trim()}
            aria-busy={submitting || createTask.isPending}
          >
            {submitting || createTask.isPending ? "Adding…" : "Add"}
          </button>
        ) : (
          <kbd className="kbd mr-2 hidden md:inline-flex">↵</kbd>
        )}
      </div>

      {expanded ? (
        <p className="px-2 pt-1 text-12 leading-relaxed text-muted">
          For example: “Read #p1 @home every Monday” — #p1 is most urgent
          and @home names one list.
        </p>
      ) : null}

      {notesOpen ? (
        <textarea
          ref={noteRef}
          value={note}
          onChange={(event) => setNote(event.target.value)}
          rows={2}
          maxLength={100_000}
          placeholder="Add a note to this reminder…"
          aria-label="Quick add note"
          className="mt-1 w-full resize-none border-0 bg-transparent px-3 py-1 text-13 leading-relaxed text-ink-soft outline-none placeholder:text-faint"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              collapse();
            } else if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void submit();
            }
          }}
        />
      ) : null}

      {expanded ? (
        <div className="mt-1 flex flex-wrap items-center gap-1 px-1 pb-0.5">
          <button
            type="button"
            className={cn("chip", (date || dateCleared) && "chip-active")}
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
          <button
            type="button"
            className={cn("chip", notesOpen && "chip-active")}
            aria-expanded={notesOpen}
            onClick={() => {
              setNotesOpen((open) => !open);
              window.requestAnimationFrame(() => noteRef.current?.focus());
            }}
          >
            <FileText className="h-3.5 w-3.5" aria-hidden="true" />
            Add note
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
          {date || dateCleared || time || selectedList !== listId ? (
            <button
              type="button"
              className="chip text-faint"
              onClick={() => {
                setDate("");
                setDateCleared(false);
                setTime("");
                setSelectedList(listId);
                setListManuallySet(false);
              }}
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" /> Clear
            </button>
          ) : null}
        </div>
      ) : null}

      {chipsOpen === "date" ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-hairline px-2 py-2">
          <input
            type="date"
            className="input date-input min-h-10 w-auto flex-1 text-13"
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
            className="input date-input min-h-10 w-auto flex-1 text-13"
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
            onChange={(event) => {
              setSelectedList(event.target.value || null);
              setListManuallySet(true);
            }}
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
