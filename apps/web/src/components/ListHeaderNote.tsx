import { useEffect, useRef, useState } from "react";
import { ChevronDown, FileText, Sparkles } from "lucide-react";
import type { TaskList } from "@/api";
import { listDisplayName, plural } from "@/lib/format";
import { useUpdateListNote } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { useShell } from "./shell-context";

type SaveStatus = "idle" | "saving" | "saved";

/**
 * Optional list header note. Empty lists keep a quiet text trigger; a
 * populated note becomes a tinted card that collapses to one line. Autosave is
 * debounced 500ms and persists the collapsed flag alongside the text.
 */
export function ListHeaderNote({
  list,
  openCount,
}: {
  list: TaskList;
  openCount: number;
}) {
  const save = useUpdateListNote();
  const shell = useShell();
  const savedRef = useRef(list.headerNote ?? "");
  const timerRef = useRef<number | null>(null);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(list.headerNote ?? "");
  const [collapsed, setCollapsed] = useState(Boolean(list.headerNoteCollapsed));
  const [status, setStatus] = useState<SaveStatus>("idle");

  useEffect(() => {
    savedRef.current = list.headerNote ?? "";
    setValue(list.headerNote ?? "");
    setCollapsed(Boolean(list.headerNoteCollapsed));
    setEditing(false);
    setStatus("idle");
    // Only a different list resets the editor; in-place saves do not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list.id]);

  useEffect(() => {
    if (editing) return;
    const incoming = list.headerNote ?? "";
    if (incoming === savedRef.current) return;
    savedRef.current = incoming;
    setValue(incoming);
  }, [editing, list.headerNote]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const persist = (
    next: string,
    nextCollapsed: boolean,
    onSaved?: () => void,
  ) => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    setStatus("saving");
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      save.mutate(
        {
          list,
          patch: {
            headerNote: next.trim() ? next : null,
            headerNoteCollapsed: nextCollapsed,
          },
        },
        {
          onSuccess: () => {
            savedRef.current = next.trim() ? next : "";
            setStatus("saved");
            onSaved?.();
          },
          onError: () => setStatus("idle"),
        },
      );
    }, 500);
  };

  const hasNote = value.trim() !== "";

  if (!hasNote && !editing) {
    return (
      <p className="mt-1 text-12 text-muted">
        {openCount} open {plural(openCount, "task")} ·{" "}
        <button
          type="button"
          className="text-accent underline underline-offset-2"
          onClick={() => {
            setEditing(true);
            setCollapsed(false);
            setValue("");
          }}
        >
          + Add list note
        </button>
      </p>
    );
  }

  return (
    <section
      className="group mt-3 rounded-md border border-hairline bg-white/[0.02]"
      aria-label={`Note for ${listDisplayName(list)}`}
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          className="inline-flex min-h-8 items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-faint hover:text-ink-soft"
          aria-expanded={!collapsed}
          onClick={() => {
            const next = !collapsed;
            setCollapsed(next);
            persist(value, next);
          }}
        >
          <FileText className="h-3.5 w-3.5" aria-hidden="true" />
          List note
          <ChevronDown
            className={cn(
              "h-3.5 w-3.5 transition-transform",
              !collapsed && "rotate-180",
            )}
            aria-hidden="true"
          />
        </button>
        <div className="ml-auto flex items-center gap-2">
          {status !== "idle" ? (
            <span className="text-11 text-faint" role="status" aria-live="polite">
              {status === "saving" ? "Saving…" : "Saved"}
            </span>
          ) : null}
          {hasNote ? (
            <button
              type="button"
              className="chip opacity-100 transition-opacity focus-visible:opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100"
              onClick={() => {
                void (async () => {
                  if (timerRef.current !== null) {
                    window.clearTimeout(timerRef.current);
                    timerRef.current = null;
                    try {
                      await save.mutateAsync({
                        list,
                        patch: {
                          headerNote: value.trim() ? value : null,
                          headerNoteCollapsed: collapsed,
                        },
                      });
                      savedRef.current = value.trim() ? value : "";
                    } catch {
                      // The save hook surfaces the error toast.
                    }
                  }
                  shell.openHermesWithPrompt(
                    `Extract tasks from the header note for the list “${listDisplayName(list)}”. Preserve the note text exactly; propose create_item operations only.`,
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

      {collapsed ? (
        <button
          type="button"
          className="block w-full truncate border-t border-hairline px-3 py-2 text-left text-13 text-ink-soft hover:bg-selection/40"
          onClick={() => {
            setCollapsed(false);
            persist(value, false);
          }}
        >
          {value.trim()}
        </button>
      ) : (
        <textarea
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            persist(event.target.value, false);
          }}
          onFocus={() => setEditing(true)}
          onBlur={() => {
            setEditing(false);
            if (!value.trim()) setCollapsed(false);
          }}
          rows={Math.max(3, Math.min(8, value.split("\n").length + 1))}
          maxLength={100_000}
          placeholder="Context for this list: the goal, the meeting, the loose thread…"
          aria-label={`List note for ${listDisplayName(list)}`}
          className="block max-h-[220px] w-full resize-none overflow-y-auto border-0 border-t border-hairline bg-transparent px-3 py-2 text-13 leading-relaxed text-ink-soft outline-none placeholder:text-faint"
        />
      )}
    </section>
  );
}
