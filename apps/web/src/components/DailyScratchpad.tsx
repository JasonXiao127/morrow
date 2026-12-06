import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Sparkles } from "lucide-react";
import { formatGroupDate } from "@/lib/format";
import { useAppData, useSaveDailyNote } from "@/lib/queries";
import { useShell } from "./shell-context";
import { Markdown } from "./Markdown";
import { cn } from "@/lib/utils";

type SaveStatus = "idle" | "saving" | "saved";

const BULLET_RE = /^(\s*)- /;

/**
 * Borderless daily scratchpad. Autosaves the whole string after 500ms; empty
 * content deletes the server row. `- ` continues bullets, Tab indents, and
 * the focused textarea hands URL clicks to the rendered preview.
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
  const shell = useShell();
  const note = dailyNotes.find((candidate) => candidate.date === date);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastSavedRef = useRef(note?.content ?? "");
  const timerRef = useRef<number | null>(null);
  const [value, setValue] = useState(note?.content ?? "");
  const [focused, setFocused] = useState(false);
  const [status, setStatus] = useState<SaveStatus>("idle");

  // Load a different day without clobbering unsaved text for the same day.
  useEffect(() => {
    const current = dailyNotes.find((candidate) => candidate.date === date);
    const content = current?.content ?? "";
    lastSavedRef.current = content;
    setValue(content);
    setStatus("idle");
    // Only the date should reset the editor; note updates are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date]);

  // Another tab (or an applied Hermes proposal) may update the note while
  // this editor is not focused.
  useEffect(() => {
    if (focused) return;
    const content = note?.content ?? "";
    if (content === lastSavedRef.current) return;
    lastSavedRef.current = content;
    setValue(content);
  }, [focused, note?.content]);

  useEffect(() => {
    const focus = () => textareaRef.current?.focus();
    window.addEventListener("morrow:focus-scratchpad", focus);
    return () => window.removeEventListener("morrow:focus-scratchpad", focus);
  }, []);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const persist = (next: string) => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    setStatus("saving");
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      save.mutate(
        { date, content: next },
        {
          onSuccess: () => {
            lastSavedRef.current = next;
            setStatus("saved");
          },
          onError: () => setStatus("idle"),
        },
      );
    }, 500);
  };

  const onChange = (next: string) => {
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

    if (event.key === "Tab") {
      event.preventDefault();
      if (event.shiftKey) {
        const lineStart = before.lastIndexOf("\n") + 1;
        const linePrefix = value.slice(lineStart, lineStart + 2);
        if (linePrefix === "  ") {
          const next = value.slice(0, lineStart) + value.slice(lineStart + 2);
          onChange(next);
          window.requestAnimationFrame(() => {
            const caret = Math.max(lineStart, start - 2);
            textarea.setSelectionRange(caret, Math.max(caret, end - 2));
          });
        }
        return;
      }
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

  return (
    <section
      className={cn("mt-8", className)}
      aria-labelledby={`scratchpad-${date}`}
      data-daily-scratchpad={date}
    >
      <div className="flex items-center gap-2 border-t border-hairline pt-3">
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
                  if (timerRef.current !== null) {
                    window.clearTimeout(timerRef.current);
                    timerRef.current = null;
                    try {
                      await save.mutateAsync({ date, content: value });
                      lastSavedRef.current = value;
                    } catch {
                      // The error toast is owned by the save hook.
                    }
                  }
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
          if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
            timerRef.current = null;
            save.mutate(
              { date, content: value },
              {
                onSuccess: () => {
                  lastSavedRef.current = value;
                  setStatus("saved");
                },
                onError: () => setStatus("idle"),
              },
            );
          }
        }}
        onKeyDown={onKeyDown}
        placeholder={`Jot down notes, meeting thoughts, or fleeting context for ${label}…`}
        aria-label={`Scratchpad for ${date}`}
        rows={Math.max(3, Math.min(14, value.split("\n").length + 1))}
        className={cn(
          "mt-2 w-full resize-none border-0 bg-transparent px-1 py-1 text-14 leading-relaxed text-ink outline-none placeholder:text-faint",
          !focused && hasContent && "sr-only",
        )}
        data-daily-scratchpad-input
      />
    </section>
  );
}
