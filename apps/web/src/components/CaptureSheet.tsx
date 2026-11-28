import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bell,
  CalendarClock,
  Check,
  List as ListIcon,
  Repeat2,
  Sparkles,
  X,
} from "lucide-react";
import {
  apiErrorMessage,
  captureApi,
  isMissingRoute,
  type ParsedCapture,
  type TaskList,
} from "@/api";
import {
  formatDateKey,
  formatShortDate,
  formatTime,
  formatTimestamp,
  listDisplayName,
  parseDateKey,
} from "@/lib/format";
import { useAppData, useCreateTask } from "@/lib/queries";
import {
  captureScheduleFromParsed,
  recurrenceLabelForValue,
  RECURRENCE_OPTIONS,
  recurrenceNeedsStart,
  rruleEndFields,
  rruleForValue,
  scheduleFields,
  stripRruleBounds,
  toDateTimeLocalInZone,
  wallDateTimeFromLocal,
  wallDateTimeInZoneToIso,
} from "@/lib/schedule";
import { uuidv7 } from "@/lib/utils";
import { useOnline } from "@/lib/hooks";

import { DialogFrame } from "./DialogFrame";

const REPEAT_DATE_ERROR = "Choose a date or time before setting a repeat.";

/**
 * The deterministic parser can leave a dangling connector after removing a
 * date phrase ("Milk at", "Dinner on"). Tidy only trailing connector words so
 * the stored title reads like a task, not a fragment.
 */
function tidyParsedTitle(value: string): string {
  let next = value.trim();
  for (let i = 0; i < 3; i += 1) {
    const cleaned = next
      .replace(/[\s,;:.\-]+$/g, "")
      .replace(/\s+(?:at|on|by|for|from|in|to|the|a|an)$/i, "")
      .trim();
    if (cleaned === next) break;
    next = cleaned;
  }
  return next;
}

/**
 * The parser returns a list *name* (`@Errands`), while the create payload needs
 * a list id. Resolve it against the visible lists, case-insensitively. If no
 * live list matches, leave it in the Inbox and surface that honestly instead of
 * silently dropping the marker.
 */
function resolveCaptureListId(
  parsed: ParsedCapture | null,
  lists: TaskList[],
): string {
  if (!parsed) return "";
  if (parsed.listId) return parsed.listId;
  const name = parsed.listName?.trim().toLowerCase();
  if (!name) return "";
  return (
    lists.find(
      (list) => listDisplayName(list).trim().toLowerCase() === name,
    )?.id ?? ""
  );
}

function parsedDateLabel(
  parsed: ParsedCapture | null,
  timeZone?: string,
): string | null {
  if (!parsed) return null;
  if (parsed.dueAt) {
    const date = new Date(parsed.dueAt);
    if (!Number.isNaN(date.getTime())) {
      return `${formatShortDate(date, timeZone)} · ${formatTime(date, timeZone)}`;
    }
  }
  if (parsed.dueDate) {
    const key = parsed.dueDate.slice(0, 10);
    return `All day · ${formatDateKey(key)}`;
  }
  return null;
}

/**
 * Quick capture (plan §9).
 *
 * Types a sentence → debounced POST /api/capture/parse → preview chips for
 * title/date/repeat → POST /api/tasks. The preview is editable, and if the
 * parser route is not deployed yet the manual fields still create the task.
 */
export function CaptureSheet({
  open,
  onOpenChange,
  initialListId,
  initialDate,
  initialTitle,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialListId?: string | null;
  initialDate?: string;
  initialTitle?: string;
}) {
  const { lists, user } = useAppData();
  const createTask = useCreateTask();
  const online = useOnline();
  const accountTimezone =
    user?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;

  const [title, setTitle] = useState("");
  const [listId, setListId] = useState("");
  const [dateValue, setDateValue] = useState("");
  const [allDay, setAllDay] = useState(false);
  const [recurrence, setRecurrence] = useState("none");
  const [customRrule, setCustomRrule] = useState("");
  const [parsed, setParsed] = useState<ParsedCapture | null>(null);
  const [parsing, setParsing] = useState(false);
  const [parserAvailable, setParserAvailable] = useState(true);
  const [ignoreParsedTitle, setIgnoreParsedTitle] = useState(false);
  const [manualSchedule, setManualSchedule] = useState(false);
  const [manualList, setManualList] = useState(Boolean(initialListId));
  const [error, setError] = useState<string | null>(null);
  const submitInFlight = useRef(false);

  const dateRef = useRef<HTMLInputElement>(null);
  const repeatRef = useRef<HTMLSelectElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(initialTitle ?? "");
    setListId(initialListId ?? "");
    setDateValue(initialDate ?? "");
    setAllDay(Boolean(initialDate));
    setRecurrence("none");
    setCustomRrule("");
    setParsed(null);
    setParsing(false);
    setParserAvailable(true);
    setIgnoreParsedTitle(false);
    setManualSchedule(Boolean(initialDate));
    setManualList(Boolean(initialListId));
    setError(null);
  }, [initialDate, initialListId, initialTitle, open]);

  // A repeat-without-date error becomes stale as soon as the user supplies the
  // missing date. Clear it from live state so the form stops asking for input
  // that is already visible.
  useEffect(() => {
    if (!dateValue) return;
    setError((current) => (current === REPEAT_DATE_ERROR ? null : current));
  }, [dateValue]);

  const lastTimezoneRef = useRef(accountTimezone);
  useEffect(() => {
    const previous = lastTimezoneRef.current;
    lastTimezoneRef.current = accountTimezone;
    if (previous === accountTimezone || !open) return;
    // The parse (and any manual wall time) was computed for the previous zone.
    // Drop the suggestion and rebase a timed value through its instant.
    setParsed(null);
    if (!allDay && dateValue) {
      const iso = wallDateTimeInZoneToIso(dateValue, previous);
      if (iso) setDateValue(toDateTimeLocalInZone(iso, accountTimezone));
    }
  }, [accountTimezone, allDay, dateValue, open]);

  useEffect(() => {
    if (!open) return;
    // A calendar day (or another surface) can seed a date as the sheet opens.
    // Effects from the same render still see the previous `manualSchedule`
    // value, so treat the seed itself as manual for this pass; otherwise the
    // empty-title branch below clears the date before it is ever shown.
    const hasSeededDate = Boolean(initialDate);
    const trimmed = title.trim();
    if (trimmed.length < 2 || !online) {
      setParsed(null);
      setParsing(false);
      if (!manualSchedule && !hasSeededDate) {
        setAllDay(false);
        setDateValue("");
        setRecurrence("none");
        setCustomRrule("");
      }
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setParsing(true);
      void (async () => {
        try {
          const result = await captureApi.parse(
            trimmed,
            accountTimezone,
            controller.signal,
          );
          if (controller.signal.aborted) return;
          setParsed(result);
          setParserAvailable(true);
          if (!manualSchedule && !hasSeededDate) {
            const schedule = captureScheduleFromParsed(result, accountTimezone);
            setAllDay(schedule.allDay);
            setDateValue(schedule.allDay ? schedule.dateLocal : schedule.dateTimeLocal);
            setRecurrence(schedule.recurrence);
            setCustomRrule(schedule.customRrule);
          }
          if (!manualList && !initialListId) {
            setListId(resolveCaptureListId(result, lists));
          }
        } catch (parseError) {
          if (controller.signal.aborted) return;
          if (isMissingRoute(parseError)) {
            setParserAvailable(false);
          }
          setParsed(null);
          if (!manualSchedule && !hasSeededDate) {
            // Never leave a stale suggestion from the previous text in place.
            setAllDay(false);
            setDateValue("");
            setRecurrence("none");
            setCustomRrule("");
          }
        } finally {
          if (!controller.signal.aborted) setParsing(false);
        }
      })();
    }, 450);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    accountTimezone,
    initialDate,
    initialListId,
    lists,
    manualList,
    manualSchedule,
    online,
    open,
    title,
  ]);

  const effectiveRecurrence = recurrence;
  const dateLabel = parsed && !manualSchedule
    ? parsedDateLabel(parsed, accountTimezone)
    : dateValue
      ? allDay
        ? parseDateKey(dateValue.slice(0, 10))
          ? `All day · ${formatDateKey(dateValue.slice(0, 10))}`
          : dateValue
        : `${formatShortDate(new Date(dateValue))} · ${formatTime(new Date(dateValue))}`
      : null;
  const savedTitle = useMemo(() => {
    if (ignoreParsedTitle) return title.trim();
    const parsedTitle = parsed?.title ? tidyParsedTitle(parsed.title) : "";
    return parsedTitle || title.trim();
  }, [ignoreParsedTitle, parsed?.title, title]);
  const parsedListId = resolveCaptureListId(parsed, lists);
  const parsedList = lists.find((list) => list.id === parsedListId);

  const markScheduleManual = () => {
    setManualSchedule(true);
  };

  const applySuggestion = () => {
    if (!parsed) return;
    const schedule = captureScheduleFromParsed(parsed, accountTimezone);
    setManualSchedule(false);
    setAllDay(schedule.allDay);
    setDateValue(schedule.allDay ? schedule.dateLocal : schedule.dateTimeLocal);
    setRecurrence(schedule.recurrence);
    setCustomRrule(schedule.customRrule);
    if (!manualList) setListId(resolveCaptureListId(parsed, lists));
  };

  const submit = async () => {
    // A double-click, Enter plus click, or a keyboard repeat can submit before
    // the mutation's pending state renders. Guard synchronously so one form
    // submission can only create one task.
    if (submitInFlight.current) return;
    const typed = title.trim();
    if (!typed) {
      setError("Give the reminder a title.");
      textRef.current?.focus();
      return;
    }
    const timezone = accountTimezone;
    const useParsedSchedule = Boolean(parsed) && !manualSchedule;
    const customRule = stripRruleBounds(customRrule);
    if (
      !useParsedSchedule &&
      effectiveRecurrence === "custom" &&
      customRule.trim() === ""
    ) {
      setError("Enter a custom RRULE, or choose a repeat preset.");
      repeatRef.current?.focus();
      return;
    }
    const schedule = useParsedSchedule && parsed
      ? {
          dueAt: parsed.dueAt ?? null,
          dueDate: parsed.dueDate ? parsed.dueDate.slice(0, 10) : null,
          allDay: Boolean(parsed.allDay || (parsed.dueDate && !parsed.dueAt)),
          timezone: parsed.timezone ?? timezone,
          rrule: stripRruleBounds(parsed.rrule) || null,
          dtstartLocal:
            parsed.dtstartLocal ??
            (parsed.dueAt
              ? wallDateTimeFromLocal(
                  toDateTimeLocalInZone(parsed.dueAt, accountTimezone),
                )
              : parsed.dueDate?.slice(0, 10) ?? null),
        }
      : scheduleFields({
          dateTimeLocal: allDay ? "" : dateValue,
          dateLocal: allDay ? dateValue.slice(0, 10) : "",
          allDay,
          rrule: effectiveRecurrence,
          customRrule: customRule,
          timezone,
        });

    const requestedRrule =
      useParsedSchedule && parsed
        ? parsed.rrule ?? null
        : rruleForValue(effectiveRecurrence, customRule);
    if (
      recurrenceNeedsStart({
        rrule: requestedRrule,
        dueAt: schedule.dueAt,
        dueDate: schedule.dueDate,
      })
    ) {
      setError(REPEAT_DATE_ERROR);
      dateRef.current?.focus();
      return;
    }

    // A custom RRULE may carry inline COUNT/UNTIL. The rule itself is stored
    // without those tokens, so carry them into the dedicated columns or the
    // series would be saved unbounded.
    const bounds = rruleEndFields(
      useParsedSchedule
        ? parsed?.rrule ?? null
        : effectiveRecurrence === "custom"
          ? customRrule
          : null,
    );

    const input = {
      id: uuidv7(),
      title: savedTitle || typed,
      listId: listId || (manualList ? null : resolveCaptureListId(parsed, lists)) || null,
      timezone,
      remindAt: useParsedSchedule ? parsed?.remindAt ?? null : null,
      reminderTimeLocal: useParsedSchedule
        ? parsed?.reminderTimeLocal ?? null
        : null,
      remindOffsetMinutes: useParsedSchedule
        ? parsed?.remindOffsetMinutes ?? null
        : null,
      // `#p1`–`#p4` in the capture text must survive into the created task,
      // even when the user edits the date/repeat by hand. Omit the field when
      // the sentence has no priority instead of sending null.
      priority: parsed?.priority ?? undefined,
      ...schedule,
      ...(schedule.rrule
        ? {
            recurrenceCount:
              bounds.mode === "count" ? Number(bounds.count) : null,
            recurrenceUntilDate:
              bounds.mode === "date" ? bounds.untilDate : null,
          }
        : {}),
    };

    setError(null);
    submitInFlight.current = true;
    try {
      await createTask.mutateAsync(input);
      onOpenChange(false);
    } catch (submitError) {
      setError(apiErrorMessage(submitError));
    } finally {
      submitInFlight.current = false;
    }
  };

  const recurrenceText = recurrenceLabelForValue(
    effectiveRecurrence,
    parsed?.rrule,
  );
  const reminderLabel = parsed?.remindAt
    ? formatTimestamp(parsed.remindAt, accountTimezone)
    : null;

  return (
    <DialogFrame
      open={open}
      onOpenChange={onOpenChange}
      title="Capture a task"
      description="Type a sentence; Morrow reads the date and repeat before saving."
      kind="sheet"
    >
      <form
        className="flex max-h-[inherit] flex-col"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            void submit();
          }
        }}
      >
        <div className="flex items-start justify-between gap-3 px-5 pb-3 pt-5 md:px-6 md:pt-6">
          <div>
            <h2 className="serif text-22">Capture it, sort it later.</h2>
            <p className="mt-1 text-13 text-muted">
              A title is enough. Dates are optional.
            </p>
          </div>
          <button
            type="button"
            className="icon-btn -mr-2 -mt-2"
            aria-label="Close capture"
            onClick={() => onOpenChange(false)}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5 md:px-6">
          <label htmlFor="capture-title" className="field-label">
            Task
          </label>
          <textarea
            id="capture-title"
            ref={textRef}
            className="textarea min-h-24 text-15"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="Milk, tomorrow at 9 — or just “call the dentist”"
            autoFocus
            maxLength={500}
            aria-describedby="capture-title-help"
          />
          <p id="capture-title-help" className="field-help">
            {!online
              ? "Offline: capture saves on this device and syncs when you reconnect."
              : parsing
                ? "Reading the date and repeat…"
                : parserAvailable
                  ? "Dates and repeats are read from the sentence; everything stays editable."
                  : "The date parser isn’t deployed yet. Use the fields below and the task still saves."}
          </p>

          <div
            className="mt-3 flex min-h-11 flex-wrap items-center gap-1.5"
            role="status"
            aria-live="polite"
          >
            {parsed && savedTitle && savedTitle !== title.trim() ? (
              <span className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-accent/30 bg-accent-soft px-3 text-12 text-accent">
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                Saves as “{savedTitle}”
                <button
                  type="button"
                  className="inline-flex min-h-11 items-center underline underline-offset-2"
                  onClick={() => setIgnoreParsedTitle(true)}
                >
                  keep mine
                </button>
              </span>
            ) : null}
            {dateLabel ? (
              <button
                type="button"
                className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-hairline bg-surface px-3 text-12 text-ink-soft hover:border-hairline-strong"
                onClick={() => dateRef.current?.focus()}
              >
                <CalendarClock className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                {dateLabel}
              </button>
            ) : null}
            {effectiveRecurrence !== "none" ? (
              <button
                type="button"
                className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-hairline bg-surface px-3 text-12 text-ink-soft hover:border-hairline-strong"
                onClick={() => repeatRef.current?.focus()}
              >
                <Repeat2 className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                {recurrenceText}
              </button>
            ) : null}
            {reminderLabel ? (
              <span className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-hairline bg-surface px-3 text-12 text-ink-soft">
                <Bell className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                {reminderLabel}
              </span>
            ) : null}
            {manualSchedule && parsed ? (
              <button
                type="button"
                className="btn btn-ghost min-h-11 px-2 text-12"
                onClick={applySuggestion}
              >
                Use suggestion
              </button>
            ) : null}
            {parsing ? (
              <span className="inline-flex items-center gap-1.5 text-12 text-faint">
                <span className="skeleton h-3 w-24" /> parsing
              </span>
            ) : null}
          </div>

          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <div className="min-w-0">
              <label htmlFor="capture-list" className="field-label">
                List
              </label>
              <select
                id="capture-list"
                className="select"
                value={listId}
                onChange={(event) => {
                  setListId(event.target.value);
                  setManualList(true);
                }}
              >
                <option value="">Inbox</option>
                {lists.map((list) => (
                  <option key={list.id} value={list.id}>
                    {listDisplayName(list)}
                  </option>
                ))}
              </select>
            </div>
            <div className="min-w-0">
              <label
                htmlFor="capture-when"
                className="field-label flex items-center gap-1.5"
              >
                <CalendarClock className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                When
              </label>
              <input
                id="capture-when"
                ref={dateRef}
                type={allDay ? "date" : "datetime-local"}
                className="input"
                value={allDay ? dateValue.slice(0, 10) : dateValue}
                onChange={(event) => {
                  setDateValue(event.target.value);
                  markScheduleManual();
                }}
              />
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <label className="flex min-h-11 cursor-pointer items-center gap-2 text-12 text-muted">
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-[var(--accent)]"
                    checked={allDay}
                    onChange={(event) => {
                      const next = event.target.checked;
                      setAllDay(next);
                      markScheduleManual();
                      if (!dateValue) return;
                      if (next) setDateValue(dateValue.slice(0, 10));
                      else if (!dateValue.includes("T")) {
                        setDateValue(`${dateValue.slice(0, 10)}T09:00`);
                      }
                    }}
                  />
                  All day
                </label>
                {dateValue ? (
                  <button
                    type="button"
                    className="btn btn-ghost min-h-11 px-2 text-12"
                    onClick={() => {
                      setDateValue("");
                      markScheduleManual();
                    }}
                  >
                    Clear
                  </button>
                ) : null}
              </div>
            </div>
          </div>

          <div className="mt-4">
            <label htmlFor="capture-repeat" className="field-label">
              Repeat
            </label>
            <select
              id="capture-repeat"
              ref={repeatRef}
              className="select"
              value={recurrence}
              onChange={(event) => {
                setRecurrence(event.target.value);
                markScheduleManual();
              }}
            >
              {RECURRENCE_OPTIONS.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
              <option value="custom">Custom RRULE…</option>
            </select>
            {recurrence === "custom" ? (
              <input
                className="input mono mt-2 text-12"
                value={customRrule}
                onChange={(event) => {
                  setCustomRrule(event.target.value);
                  markScheduleManual();
                }}
                placeholder="RRULE:FREQ=WEEKLY;INTERVAL=2"
                aria-label="Custom recurrence rule"
              />
            ) : null}
          </div>

          {parsedList &&
          !manualList &&
          !initialListId &&
          parsedList.id === listId ? (
            <p className="mt-3 inline-flex items-center gap-1.5 text-12 text-muted">
              <ListIcon className="h-3.5 w-3.5" aria-hidden="true" />
              Matched to {listDisplayName(parsedList)}
            </p>
          ) : null}
          {parsed?.listName && !parsedList && !manualList && !initialListId ? (
            <p className="mt-3 inline-flex items-center gap-1.5 text-12 text-warning">
              <ListIcon className="h-3.5 w-3.5" aria-hidden="true" />
              No list named @{parsed.listName}; saving to Inbox.
            </p>
          ) : null}

          {error ? (
            <p role="alert" className="mt-4 text-13 text-danger">
              {error}
            </p>
          ) : null}
        </div>

        <div className="safe-bottom flex items-center justify-between gap-3 border-t border-hairline px-5 pb-4 pt-3 md:px-6">
          <span className="hidden text-12 text-faint sm:inline">
            <kbd className="kbd">⌘</kbd> <kbd className="kbd">↵</kbd> to capture
          </span>
          <div className="ml-auto flex gap-2">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={createTask.isPending}
              aria-busy={createTask.isPending}
            >
              <Check className="h-4 w-4" aria-hidden="true" />
              {createTask.isPending ? "Capturing…" : "Capture"}
            </button>
          </div>
        </div>
      </form>
    </DialogFrame>
  );
}
