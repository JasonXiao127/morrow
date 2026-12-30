import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Plus, Sparkles } from "lucide-react";
import { withDailyNoteLock } from "@/lib/daily-note-lock";
import { formatGroupDate } from "@/lib/format";
import { useAppData, useCreateTask, useSaveDailyNote } from "@/lib/queries";
import { scheduleFields } from "@/lib/schedule";
import { useShell } from "./shell-context";
import { Markdown } from "./Markdown";
import { cn, uuidv7 } from "@/lib/utils";

type SaveStatus = "idle" | "saving" | "saved";

const BULLET_RE = /^(\s*)- /;

interface ScratchpadBullet {
  lineIndex: number;
  title: string;
}

/**
 * Per-date save state. Autosaves are serialized through `pumping`: while one
 * PUT is in flight, further typing only updates `draft`, and the pump loop
 * re-reads it after the in-flight PUT settles — so saves coalesce to the
 * latest text and a slow earlier PUT can never land after (and regress) a
 * newer one. `seq` is monotonic per state; a response only applies to
 * `saved`/status when it is still the latest issued sequence. The state
 * object outlives a date switch (the switch effect detaches and flushes it),
 * so a pending save always lands on the date it was typed for, while its
 * callbacks can no longer touch the new date's editor.
 */
interface ScratchpadSaveState {
  date: string;
  draft: string;
  saved: string;
  seq: number;
  pumping: Promise<boolean> | null;
  detached: boolean;
}

/**
 * Bullets in note order for the deterministic “add as task” row. The title is
 * the bullet text with its leading indent and `- ` stripped; indented
 * continuation lines belong to the preceding bullet, stripped of their indent
 * and joined with a single space. Empty bullets offer no action.
 */
function scratchpadBullets(content: string): ScratchpadBullet[] {
  const bullets: ScratchpadBullet[] = [];
  let parts: string[] = [];
  let lineIndex = -1;
  const flush = () => {
    const title = parts.join(" ").trim();
    if (lineIndex >= 0 && title) bullets.push({ lineIndex, title });
    parts = [];
    lineIndex = -1;
  };
  content.split("\n").forEach((line, index) => {
    const bullet = BULLET_RE.exec(line);
    if (bullet) {
      flush();
      lineIndex = index;
      const text = line.slice(bullet[0].length).trim();
      if (text) parts = [text];
      return;
    }
    if (lineIndex >= 0 && /^\s+\S/.test(line)) {
      parts.push(line.trim());
      return;
    }
    flush();
  });
  flush();
  return bullets;
}

/**
 * Borderless daily scratchpad. Autosaves the whole string after 500ms; empty
 * content deletes the server row. `- ` continues bullets. Each bullet also
 * offers a deterministic, AI-off-safe action to add it as an all-day task for
 * this date. Tab indents and Shift+Tab dedents only in interior editing
 * contexts (a dedentable line, or anywhere except the boundaries below);
 * Tab on the last line of a multi-line note (or at the end of a one-line
 * note) and Shift+Tab with
 * nothing to dedent (or at the very start) instead move focus onward —
 * the textarea must never trap Tab. Escape blurs. The focused textarea
 * hands URL clicks to the rendered preview.
 */
export function DailyScratchpad({
  date,
  className,
}: {
  date: string;
  className?: string;
}) {
  const { dailyNotes, user } = useAppData();
  const save = useSaveDailyNote();
  const createTask = useCreateTask();
  const shell = useShell();
  const note = dailyNotes.find((candidate) => candidate.date === date);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastSavedRef = useRef(note?.content ?? "");
  const timerRef = useRef<number | null>(null);
  // Latest-value refs so flushes (chip click, unmount) never act on the
  // stale state/save closures captured by an earlier render.
  const valueRef = useRef(note?.content ?? "");
  const saveRef = useRef(save);
  const saveStateRef = useRef<ScratchpadSaveState>({
    date,
    draft: note?.content ?? "",
    saved: note?.content ?? "",
    seq: 0,
    pumping: null,
    detached: false,
  });
  const [value, setValue] = useState(note?.content ?? "");
  const [focused, setFocused] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [status, setStatus] = useState<SaveStatus>("idle");
  valueRef.current = value;
  saveRef.current = save;

  const runSaveMutation = (payload: {
    date: string;
    content: string;
  }): Promise<unknown> => {
    const mutation = saveRef.current as {
      mutateAsync?: (vars: { date: string; content: string }) => Promise<unknown>;
      mutate?: (
        vars: { date: string; content: string },
        options?: {
          onSuccess?: () => void;
          onError?: (error: unknown) => void;
        },
      ) => void;
    };
    if (typeof mutation.mutateAsync === "function") {
      return mutation.mutateAsync(payload);
    }
    return new Promise((resolve, reject) => {
      mutation.mutate?.(payload, {
        onSuccess: () => resolve(undefined),
        onError: reject,
      });
    });
  };

  // Serialized, coalescing save loop for one date's state (see the state
  // doc above). Returns the in-flight promise when a save is already
  // running: that loop re-reads `state.draft` after each PUT settles, so
  // the latest typed text is what ultimately lands.
  const pumpSaveState = (state: ScratchpadSaveState): Promise<boolean> => {
    if (state.pumping) return state.pumping;
    const run = async (): Promise<boolean> => {
      let ok = true;
      while (state.draft !== state.saved) {
        const content = state.draft;
        const seq = ++state.seq;
        const isCurrent = () =>
          saveStateRef.current === state && !state.detached;
        if (isCurrent()) setStatus("saving");
        try {
          await withDailyNoteLock(state.date, () =>
            runSaveMutation({ date: state.date, content }),
          );
          if (seq === state.seq) {
            state.saved = content;
            if (saveStateRef.current === state) {
              lastSavedRef.current = content;
            }
          }
        } catch {
          ok = false;
          if (isCurrent()) setStatus("idle");
          break;
        }
      }
      if (
        ok &&
        saveStateRef.current === state &&
        !state.detached &&
        state.draft === state.saved
      ) {
        setStatus("saved");
      }
      return ok;
    };
    state.pumping = run().finally(() => {
      state.pumping = null;
    });
    return state.pumping;
  };

  const clearSaveTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  // Load a different day. Any pending text for the previous day is flushed
  // to that day first (detached, so its completion cannot touch this
  // editor's status), never carried across or dropped.
  useEffect(() => {
    const prev = saveStateRef.current;
    if (prev.date === date) return;
    clearSaveTimer();
    prev.detached = true;
    void pumpSaveState(prev);
    const current = dailyNotes.find((candidate) => candidate.date === date);
    const content = current?.content ?? "";
    saveStateRef.current = {
      date,
      draft: content,
      saved: content,
      seq: 0,
      pumping: null,
      detached: false,
    };
    lastSavedRef.current = content;
    valueRef.current = content;
    setValue(content);
    setStatus("idle");
    // Only the date should reset the editor; note updates are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date]);

  // Another tab (or an applied Hermes proposal) may update the note while
  // this editor is not focused.
  useEffect(() => {
    if (focused) return;
    const state = saveStateRef.current;
    if (state.date !== date) return;
    const content = note?.content ?? "";
    if (content === state.saved) return;
    // An in-flight save owns the draft; once it settles the prop either
    // matches what we saved or a later prop change re-syncs here.
    if (state.pumping) return;
    state.saved = content;
    state.draft = content;
    lastSavedRef.current = content;
    valueRef.current = content;
    setValue(content);
  }, [date, focused, note?.content]);

  useEffect(() => {
    const focus = () => textareaRef.current?.focus();
    window.addEventListener("morrow:focus-scratchpad", focus);
    return () => window.removeEventListener("morrow:focus-scratchpad", focus);
  }, []);

  useEffect(() => {
    setMobileOpen(false);
  }, [date]);

  // Awaited flush (chip create, Extract tasks): resolves only once the
  // note is saved, or swallows the failure (the save hook owns the error
  // toast) so the caller's explicit action still proceeds. Returns
  // undefined when nothing is pending, letting callers stay synchronous in
  // that case. When a save is already in flight, the flush joins that pump
  // instead of issuing a concurrent PUT.
  const flushPendingSave = (): Promise<void> | undefined => {
    clearSaveTimer();
    const state = saveStateRef.current;
    if (!state.pumping && state.draft === state.saved) return undefined;
    return pumpSaveState(state).then(() => undefined);
  };

  // Fire-and-forget flush (blur, unmount, date switch). On unmount
  // (`notify: false`) the state is detached first, so no setState lands
  // after unmount and a repeated cleanup joins the same pump instead of
  // saving twice; the mutation itself lives in the query client above this
  // component and still runs after unmount.
  const flushPendingSaveInBackground = (notify: boolean) => {
    clearSaveTimer();
    const state = saveStateRef.current;
    if (!notify) state.detached = true;
    if (!state.pumping && state.draft === state.saved) return;
    void pumpSaveState(state);
  };

  // Unmount (e.g. creating the day's first task remounts Today/Day) must
  // not silently drop a still-debounced draft.
  useEffect(
    () => () => {
      flushPendingSaveInBackground(false);
    },
    // Refs are the live source; the first render's helper reads them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const persist = (next: string) => {
    const state = saveStateRef.current;
    state.draft = next;
    clearSaveTimer();
    setStatus("saving");
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void pumpSaveState(state);
    }, 500);
  };

  const onChange = (next: string) => {
    valueRef.current = next;
    setValue(next);
    persist(next);
  };

  const insertAtCursor = (text: string) => {
    const textarea = textareaRef.current;
    if (!textarea) {
      onChange(value + text);
      return;
    }
    const start = textarea.selectionStart ?? value.length;
    const end = textarea.selectionEnd ?? value.length;
    const next = `${value.slice(0, start)}${text}${value.slice(end)}`;
    onChange(next);
    window.requestAnimationFrame(() => {
      const caret = start + text.length;
      textarea.setSelectionRange(caret, caret);
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const textarea = event.currentTarget;
    const start = textarea.selectionStart ?? 0;
    const end = textarea.selectionEnd ?? 0;
    const before = value.slice(0, start);
    const currentLine = before.slice(before.lastIndexOf("\n") + 1);

    if (event.key === "Enter" && !event.shiftKey) {
      const match = BULLET_RE.exec(currentLine);
      if (match) {
        event.preventDefault();
        insertAtCursor(`\n${match[1] ?? ""}- `);
        return;
      }
    }

    if (event.key === "Escape") {
      // Always an exit: blur hands focus (and Tab order) back to the page.
      event.preventDefault();
      textarea.blur();
      return;
    }

    if (event.key === "Tab") {
      const lineStart = before.lastIndexOf("\n") + 1;
      const nextNewline = value.indexOf("\n", start);
      const lineEnd = nextNewline === -1 ? value.length : nextNewline;
      const isLastLine = lineEnd === value.length;

      if (event.shiftKey) {
        const linePrefix = value.slice(lineStart, lineStart + 2);
        // Nothing to dedent, or the caret is at the very start of the
        // note: let the keypress move focus backward instead of trapping.
        if (linePrefix !== "  " || (start === 0 && end === 0)) {
          return;
        }
        event.preventDefault();
        const next = value.slice(0, lineStart) + value.slice(lineStart + 2);
        onChange(next);
        window.requestAnimationFrame(() => {
          const caret = Math.max(lineStart, start - 2);
          textarea.setSelectionRange(caret, Math.max(caret, end - 2));
        });
        return;
      }

      // Forward boundary: on the last line of a multi-line note, or at
      // the end of a one-line note, Tab moves focus onward. Everywhere
      // else (interior lines, or mid-text in a one-line note) Tab indents.
      if (isLastLine && (value.includes("\n") || start === value.length)) {
        return;
      }
      event.preventDefault();
      insertAtCursor("  ");
      return;
    }

    if (event.key === "-" && currentLine.trim() === "" && start === end) {
      event.preventDefault();
      insertAtCursor("- ");
    }
  };

  const label = formatGroupDate(date, new Date(), user?.timezone ?? undefined);
  const hasContent = value.trim() !== "";
  const editorOpen = mobileOpen || hasContent || focused;
  const timezone =
    user?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const bullets = scratchpadBullets(value);

  const addBulletAsTask = async (bullet: ScratchpadBullet) => {
    // Flush first, awaited: creating the day's first task remounts this
    // editor, and the remount seeds from the saved note — an unflushed
    // debounce would be lost. A failed flush is swallowed by the helper
    // (its toast surfaces the error) and never blocks this explicit create.
    const flushing = flushPendingSave();
    if (flushing) await flushing;
    try {
      await createTask.mutateAsync({
        id: uuidv7(),
        title: bullet.title,
        ...scheduleFields({ dateLocal: date, allDay: true, timezone }),
      });
    } catch {
      // The create hook owns the error toast / offline outbox reporting.
    }
  };

  return (
    <section
      className={cn("mt-8 pb-20 md:pb-0", className)}
      aria-labelledby={`scratchpad-${date}`}
      data-daily-scratchpad={date}
    >
      <div className="scratchpad-sheet paper-dots px-3.5 py-3">
        <div className="flex items-center gap-2">
          <h2 id={`scratchpad-${date}`} className="label-caps">
            Scratchpad
          </h2>
          <span className="text-12 text-faint">{label}</span>
          <div className="ml-auto flex items-center gap-2">
            {status !== "idle" ? (
              <span
                className="text-11 text-faint"
                role="status"
                aria-live="polite"
              >
                {status === "saving" ? "Saving…" : "Saved"}
              </span>
            ) : null}
            {hasContent ? (
              <button
                type="button"
                className="chip"
                onClick={() => {
                  void (async () => {
                    // Flush an unsaved draft first so Hermes sees the text the
                    // user is looking at, not the previous autosave snapshot.
                    const flushing = flushPendingSave();
                    if (flushing) await flushing;
                    shell.openHermesWithPrompt(
                      `Extract tasks from the daily scratchpad for ${date}. Preserve the note text exactly; propose create_item operations only.`,
                    );
                  })();
                }}
                title="Ask Hermes to propose reminders from this note"
              >
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                Extract tasks
              </button>
            ) : null}
          </div>
        </div>

        {!hasContent && !editorOpen ? (
          <button
            type="button"
            className="chip mt-2 md:hidden"
            aria-expanded="false"
            onClick={() => {
              setMobileOpen(true);
              window.requestAnimationFrame(() => textareaRef.current?.focus());
            }}
          >
            Today’s note
          </button>
        ) : null}

        {!focused && hasContent ? (
          <div
            className="mt-2 cursor-text px-1 py-1"
            onClick={(event) => {
              if ((event.target as HTMLElement).closest("a")) return;
              setFocused(true);
              window.requestAnimationFrame(() => textareaRef.current?.focus());
            }}
          >
            <Markdown className="text-14">{value}</Markdown>
          </div>
        ) : null}

        <textarea
          ref={textareaRef}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            // Flush a pending debounce before the preview replaces the editor.
            flushPendingSaveInBackground(true);
          }}
          onKeyDown={onKeyDown}
          placeholder={`Jot down notes, meeting thoughts, or fleeting context for ${label}…`}
          aria-label={`Scratchpad for ${date}`}
          rows={Math.max(3, Math.min(14, value.split("\n").length + 1))}
          className={cn(
            "mt-2 w-full resize-none border-0 bg-transparent px-1 py-1 text-14 leading-relaxed text-ink outline-none placeholder:text-faint",
            !focused && hasContent && "sr-only",
            !editorOpen && "hidden md:block",
          )}
          data-daily-scratchpad-input
        />

        {bullets.length > 0 ? (
          <ul
            className="mt-1 flex flex-wrap gap-1.5 px-1"
            aria-label={`Bullets in the scratchpad for ${date}`}
          >
            {bullets.map((bullet) => (
              <li key={bullet.lineIndex}>
                {/* Mouse down would blur the editor into preview, shifting this
                    chip before mouseup and eating the click; prevent that for
                    mouse only (touch left alone so scroll is not blocked). */}
                <button
                  type="button"
                  className="chip"
                  disabled={createTask.isPending}
                  aria-busy={createTask.isPending}
                  aria-label={`Add as task for ${date}: ${bullet.title}`}
                  title={`Add as task for ${date}: ${bullet.title}`}
                  onPointerDown={(event) => {
                    if (event.pointerType === "mouse") event.preventDefault();
                  }}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => void addBulletAsTask(bullet)}
                >
                  <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="max-w-48 truncate">
                    {label}: {bullet.title}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  );
}
