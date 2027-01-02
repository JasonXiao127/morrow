import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bell,
  CalendarClock,
  Check,
  Flag,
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
  todayKeyInZone,
} from "@/lib/format";
import { useAppData, useCreateTask } from "@/lib/queries";
import {
  captureScheduleFromParsed,
  extractRruleBounds,
  recurrenceLabelForValue,
  RECURRENCE_OPTIONS,
  recurrenceNeedsStart,
  rruleEndFields,
  rruleForValue,
  rruleUntilUtc,
  scheduleFields,
  stripRruleBounds,
  toDateTimeLocalInZone,
  wallDateTimeFromLocal,
  wallDateTimeInZoneToIso,
} from "@/lib/schedule";
import { uuidv7 } from "@/lib/utils";
import { useOnline } from "@/lib/hooks";

import { DialogFrame } from "./DialogFrame";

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
 * The parser stores priority as 1–4 where 4 is most urgent (`#p1`); the
 * visible capture shorthand is the inverse (`#p4` for priority 1). Clamp
 * unexpected parser values so the preview can never render outside `#p1`–`#p4`.
 */
function parsedPriorityPreview(
  parsed: ParsedCapture | null,
): { tag: string; name: string } | null {
  const raw = parsed?.priority;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
  const priority = Math.min(4, Math.max(1, Math.round(raw)));
  const names = ["", "Low", "Medium", "High", "Urgent"];
  return { tag: `#p${5 - priority}`, name: names[priority] ?? "" };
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
  // The trimmed title `parsed` was computed for. A parse is only ever used
  // (displayed or submitted) while this equals the current trimmed title;
  // editing the text invalidates the previous suggestion immediately.
  const [parsedForTitle, setParsedForTitle] = useState<string | null>(null);
  // The in-flight debounced parse (registered when its timer fires), so
  // submit() can await the parse for the *current* title instead of either
  // submitting a stale suggestion or racing a second parse.
  const pendingParseRef = useRef<{
    title: string;
    promise: Promise<ParsedCapture | null>;
  } | null>(null);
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
    setParsedForTitle(null);
    pendingParseRef.current = null;
    setParsing(false);
    setParserAvailable(true);
    setIgnoreParsedTitle(false);
    setManualSchedule(Boolean(initialDate));
    setManualList(Boolean(initialListId));
    setError(null);
  }, [initialDate, initialListId, initialTitle, open]);

  const lastTimezoneRef = useRef(accountTimezone);
  useEffect(() => {
    const previous = lastTimezoneRef.current;
    lastTimezoneRef.current = accountTimezone;
    if (previous === accountTimezone || !open) return;
    // The parse (and any manual wall time) was computed for the previous zone.
    // Drop the suggestion and rebase a timed value through its instant.
    setParsed(null);
    setParsedForTitle(null);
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
      setParsedForTitle(null);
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
      // Registered (by source title) before the request settles so submit()
      // can await exactly this parse when it fires for the current title.
      const promise = (async (): Promise<ParsedCapture | null> => {
        try {
          const result = await captureApi.parse(
            trimmed,
            accountTimezone,
            controller.signal,
          );
          if (controller.signal.aborted) return null;
          setParsed(result);
          setParsedForTitle(trimmed);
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
          return result;
        } catch (parseError) {
          if (controller.signal.aborted) return null;
          if (isMissingRoute(parseError)) {
            setParserAvailable(false);
          }
          setParsed(null);
          setParsedForTitle(null);
          if (!manualSchedule && !hasSeededDate) {
            // Never leave a stale suggestion from the previous text in place.
            setAllDay(false);
            setDateValue("");
            setRecurrence("none");
            setCustomRrule("");
          }
          return null;
        } finally {
          if (!controller.signal.aborted) setParsing(false);
          if (pendingParseRef.current?.title === trimmed) {
            pendingParseRef.current = null;
          }
        }
      })();
      pendingParseRef.current = { title: trimmed, promise };
      void promise;
    }, 450);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
      if (pendingParseRef.current?.title === trimmed) {
        pendingParseRef.current = null;
      }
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

  // Editing the text away from the parsed-for title invalidates the old
  // suggestion immediately (its chips/title would otherwise still submit a
  // stale date/title if the user saves inside the 450ms debounce window).
  // Auto-applied (non-manual) schedule/list fields derived from that parse
  // are cleared with it, so even the unparsed fallback submit cannot carry
  // the stale date/list; a manual schedule/list choice is left untouched.
  useEffect(() => {
    if (parsed && parsedForTitle !== null && title.trim() !== parsedForTitle) {
      setParsed(null);
      setParsedForTitle(null);
      setIgnoreParsedTitle(false);
      if (!manualSchedule && !initialDate) {
        setAllDay(false);
        setDateValue("");
        setRecurrence("none");
        setCustomRrule("");
      }
      if (!manualList) {
        setListId(initialListId ?? "");
      }
    }
  }, [
    initialDate,
    initialListId,
    manualList,
    manualSchedule,
    parsed,
    parsedForTitle,
    title,
  ]);

  // Only a parse computed for the exact current title may be displayed or
  // submitted; anything else is treated as no parse yet.
  const displayParsed =
    parsed && parsedForTitle === title.trim() ? parsed : null;

  const effectiveRecurrence = recurrence;
  const dateLabel = displayParsed && !manualSchedule
    ? parsedDateLabel(displayParsed, accountTimezone)
    : dateValue
      ? allDay
        ? parseDateKey(dateValue.slice(0, 10))
          ? `All day · ${formatDateKey(dateValue.slice(0, 10))}`
          : dateValue
        : `${formatShortDate(new Date(dateValue))} · ${formatTime(new Date(dateValue))}`
      : null;
  const savedTitle = useMemo(() => {
    if (ignoreParsedTitle) return title.trim();
    const parsedTitle = displayParsed?.title
      ? tidyParsedTitle(displayParsed.title)
      : "";
    return parsedTitle || title.trim();
  }, [ignoreParsedTitle, displayParsed?.title, title]);
  const parsedListId = resolveCaptureListId(displayParsed, lists);
  const parsedList = lists.find((list) => list.id === parsedListId);
  const priorityPreview = parsedPriorityPreview(displayParsed);

  const markScheduleManual = () => {
    setManualSchedule(true);
  };

  const applySuggestion = () => {
    if (!displayParsed) return;
    const schedule = captureScheduleFromParsed(displayParsed, accountTimezone);
    setManualSchedule(false);
    setAllDay(schedule.allDay);
    setDateValue(schedule.allDay ? schedule.dateLocal : schedule.dateTimeLocal);
    setRecurrence(schedule.recurrence);
    setCustomRrule(schedule.customRrule);
    if (!manualList) setListId(resolveCaptureListId(displayParsed, lists));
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
    // Claim before any await so a second Cmd+Enter/click during the parse
    // below cannot submit twice.
    submitInFlight.current = true;
    try {
    // A parse may only be submitted for the exact title it was computed
    // from. If the text changed (or was never parsed) and a parse for the
    // current title is pending — in flight, or still inside its debounce
    // window (<450ms since the edit) — await/start that parse now; if it
    // fails, submit unparsed with the current title instead of resurrecting
    // the stale suggestion.
    let effectiveParsed: ParsedCapture | null = displayParsed;
    if (!effectiveParsed && online && parserAvailable && typed.length >= 2) {
      try {
        const pending = pendingParseRef.current;
        effectiveParsed =
          pending && pending.title === typed
            ? await pending.promise
            : await captureApi.parse(typed, accountTimezone);
      } catch {
        effectiveParsed = null;
      }
      if (effectiveParsed) {
        setParsed(effectiveParsed);
        setParsedForTitle(typed);
        setParserAvailable(true);
      }
    }
    const effectiveSavedTitle =
      !ignoreParsedTitle && effectiveParsed?.title
        ? tidyParsedTitle(effectiveParsed.title) || typed
        : typed;
    const timezone = accountTimezone;
    const useParsedSchedule = Boolean(effectiveParsed) && !manualSchedule;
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
    let schedule = useParsedSchedule && effectiveParsed
      ? {
          dueAt: effectiveParsed.dueAt ?? null,
          dueDate: effectiveParsed.dueDate
            ? effectiveParsed.dueDate.slice(0, 10)
            : null,
          allDay: Boolean(
            effectiveParsed.allDay ||
              (effectiveParsed.dueDate && !effectiveParsed.dueAt),
          ),
          // All-day outcomes carry NO timezone (mirrors scheduleFields: the
          // server stores null and derives the account zone, so an account
          // timezone change rebases the wall date). Timed parses keep the
          // parsed/account timezone explicitly.
          ...(
            !effectiveParsed.allDay &&
            !(effectiveParsed.dueDate && !effectiveParsed.dueAt)
              ? { timezone: effectiveParsed.timezone ?? timezone }
              : {}
          ),
          rrule: stripRruleBounds(effectiveParsed.rrule) || null,
          dtstartLocal:
            effectiveParsed.dtstartLocal ??
            (effectiveParsed.dueAt
              ? wallDateTimeFromLocal(
                  toDateTimeLocalInZone(effectiveParsed.dueAt, accountTimezone),
                )
              : effectiveParsed.dueDate?.slice(0, 10) ?? null),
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
      useParsedSchedule && effectiveParsed
        ? effectiveParsed.rrule ?? null
        : rruleForValue(effectiveRecurrence, customRule);
    if (
      recurrenceNeedsStart({
        rrule: requestedRrule,
        dueAt: schedule.dueAt,
        dueDate: schedule.dueDate,
      })
    ) {
      // A repeat without a chosen start anchors to today, all day. This also
      // covers clearing the date after picking a repeat: the rule is kept
      // instead of being rejected or silently dropped.
      const fallbackDate = todayKeyInZone(accountTimezone);
      schedule = {
        dueAt: null,
        dueDate: fallbackDate,
        allDay: true,
        // No `timezone`: all-day creates omit it (see parsed branch above).
        rrule: stripRruleBounds(requestedRrule) || null,
        dtstartLocal: fallbackDate,
      };
    }

    // A custom RRULE may carry inline COUNT/UNTIL. The rule itself is stored
    // without those tokens, so carry them into the dedicated columns or the
    // series would be saved unbounded. Preserve the exact UTC/zoned instant
    // for timed series instead of truncating a timestamp to a local date.
    const rawBoundsRule = useParsedSchedule
      ? effectiveParsed?.rrule ?? null
      : effectiveRecurrence === "custom"
        ? customRrule
        : null;
    const bounds = rruleEndFields(rawBoundsRule);
    const rawUntil = extractRruleBounds(rawBoundsRule).until;
    const boundsTimezone =
      (schedule as { timezone?: string | null }).timezone ?? timezone;
    const untilUtc =
      schedule.rrule && !schedule.allDay && bounds.mode === "date"
        ? rruleUntilUtc(rawUntil, boundsTimezone)
        : null;

    const input = {
      id: uuidv7(),
      title: effectiveSavedTitle || typed,
      listId:
        listId ||
        (manualList ? null : resolveCaptureListId(effectiveParsed, lists)) ||
        null,
      // Conditional shorthand: scheduleFields' all-day branch now omits
      // `timezone`, so an unconditional shorthand here would survive the
      // `...schedule` spread below and stamp the creation zone onto all-day
      // creates. Timed/undated outcomes keep the explicit account timezone
      // (schedule.timezone, when present, still wins via the spread).
      ...(schedule.allDay ? {} : { timezone }),
      // Omit `remindAt` entirely unless the parsed sentence supplied an
      // explicit reminder instant. Sending `remindAt: null` is an explicit
      // "no reminder" to the server (deriveReminder explicit-null-wins),
      // which left sheet-created tasks armless; omitting the key lets the
      // server derive timed -> dueAt+offset and all-day ->
      // reminderTimeLocal+offset (with the defaultRemindTime setting as the
      // all-day fallback when no reminderTimeLocal rides along).
      ...(useParsedSchedule && effectiveParsed?.remindAt
        ? { remindAt: effectiveParsed.remindAt }
        : {}),
      reminderTimeLocal: useParsedSchedule
        ? effectiveParsed?.reminderTimeLocal ?? null
        : null,
      remindOffsetMinutes: useParsedSchedule
        ? effectiveParsed?.remindOffsetMinutes ?? null
        : null,
      // `#p1`–`#p4` in the capture text must survive into the created task,
      // even when the user edits the date/repeat by hand. Omit the field when
      // the sentence has no priority instead of sending null.
      priority: effectiveParsed?.priority ?? undefined,
      ...schedule,
      ...(schedule.rrule
        ? {
            recurrenceCount:
              bounds.mode === "count" ? Number(bounds.count) : null,
            recurrenceUntilDate:
              bounds.mode === "date" && !untilUtc ? bounds.untilDate : null,
            recurrenceUntilUtc: untilUtc,
          }
        : {}),
    };

    setError(null);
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
    displayParsed?.rrule,
  );
  const reminderLabel = displayParsed?.remindAt
    ? formatTimestamp(displayParsed.remindAt, accountTimezone)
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
          {parserAvailable ? (
            <p className="field-help">
              For example: “Read #p1 @home every Monday” — #p1 is most
              urgent and @home names one list.
            </p>
          ) : null}

          <div
            className="mt-3 flex min-h-11 flex-wrap items-center gap-1.5"
            role="status"
            aria-live="polite"
          >
            {displayParsed && savedTitle && savedTitle !== title.trim() ? (
              <span className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-accent/30 bg-accent-soft px-3 text-12 text-accent">
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                Saves as “{savedTitle}”
                <button
                  type="button"
                  className="inline-flex min-h-11 items-center rounded px-1 underline underline-offset-2 transition-colors hover:bg-raised/70"
                  onClick={() => setIgnoreParsedTitle(true)}
                >
                  keep mine
                </button>
              </span>
            ) : null}
            {dateLabel ? (
              <button
                type="button"
                className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-hairline bg-surface px-3 text-12 text-ink-soft transition-colors hover:border-hairline-strong hover:bg-selection hover:text-ink"
                onClick={() => dateRef.current?.focus()}
              >
                <CalendarClock className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                {dateLabel}
              </button>
            ) : null}
            {effectiveRecurrence !== "none" ? (
              <button
                type="button"
                className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-hairline bg-surface px-3 text-12 text-ink-soft transition-colors hover:border-hairline-strong hover:bg-selection hover:text-ink"
                onClick={() => repeatRef.current?.focus()}
              >
                <Repeat2 className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                {recurrenceText}
              </button>
            ) : null}
            {priorityPreview ? (
              <span
                className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-hairline bg-surface px-3 text-12 text-ink-soft"
                title={`Priority: ${priorityPreview.name}`}
              >
                <Flag className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                {priorityPreview.tag}
              </span>
            ) : null}
            {reminderLabel ? (
              <span className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-hairline bg-surface px-3 text-12 text-ink-soft">
                <Bell className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                {reminderLabel}
              </span>
            ) : null}
            {manualSchedule && displayParsed ? (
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
                className="input date-input"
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
                <button
                  type="button"
                  className="btn btn-ghost min-h-11 px-2 text-12"
                  onClick={() => {
                    setDateValue(todayKeyInZone(accountTimezone));
                    setAllDay(true);
                    markScheduleManual();
                  }}
                >
                  Today (no time)
                </button>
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
                const next = event.target.value;
                setRecurrence(next);
                markScheduleManual();
                if (next !== "none" && !dateValue) {
                  setDateValue(todayKeyInZone(accountTimezone));
                  setAllDay(true);
                }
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
          {displayParsed?.listName &&
          !parsedList &&
          !manualList &&
          !initialListId ? (
            <p className="mt-3 inline-flex items-center gap-1.5 text-12 text-warning">
              <ListIcon className="h-3.5 w-3.5" aria-hidden="true" />
              No list named @{displayParsed.listName}; saving to Inbox.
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
