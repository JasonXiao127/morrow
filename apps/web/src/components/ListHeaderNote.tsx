import { useEffect, useRef, useState } from "react";
import { ChevronDown, FileText, Sparkles } from "lucide-react";
import type { TaskList } from "@/api";
import { listDisplayName, plural } from "@/lib/format";
import { useUpdateListNote } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { useShell } from "./shell-context";

type SaveStatus = "idle" | "saving" | "saved";

/**
 * Per-list save state. Autosaves are serialized through `pumping`: while
 * one PATCH is in flight, further typing only updates `draft`/`collapsed`,
 * and the pump loop re-reads them after the in-flight PATCH settles — so
 * saves coalesce to the latest text with the rev from the previous success
 * instead of firing concurrent PATCHes with a stale rev (self-inflicted
 * 412s). `seq` is monotonic per state and a response only applies when it
 * is still the latest issued. The state object outlives a list switch (the
 * switch effect detaches and flushes it), so pending text always lands on
 * the list it was typed for while its callbacks can no longer touch the
 * new list's editor status/`savedRef` equivalent.
 */
interface ListNoteSaveState {
  id: string;
  draft: string;
  collapsed: boolean;
  saved: string;
  savedCollapsed: boolean;
  rev: number;
  list: TaskList;
  seq: number;
  pumping: Promise<boolean> | null;
  detached: boolean;
}

function freshSaveState(list: TaskList): ListNoteSaveState {
  const note = list.headerNote ?? "";
  const collapsed = Boolean(list.headerNoteCollapsed);
  return {
    id: list.id,
    draft: note,
    collapsed,
    saved: note,
    savedCollapsed: collapsed,
    rev: typeof list.rev === "number" ? list.rev : 0,
    list,
    seq: 0,
    pumping: null,
    detached: false,
  };
}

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
  const stateRef = useRef<ListNoteSaveState>(freshSaveState(list));
  const saveRef = useRef(save);
  const timerRef = useRef<number | null>(null);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(list.headerNote ?? "");
  const [collapsed, setCollapsed] = useState(Boolean(list.headerNoteCollapsed));
  const [status, setStatus] = useState<SaveStatus>("idle");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  saveRef.current = save;
  // Keep the state's list snapshot on the latest same-list prop (rev bumps
  // from our own saves, external edits). A different list's prop never
  // overwrites the outgoing state — the switch effect owns that handoff.
  if (stateRef.current.id === list.id) {
    stateRef.current.list = list;
  }

  const runSaveMutation = (vars: {
    list: TaskList;
    patch: { headerNote: string | null; headerNoteCollapsed: boolean };
  }): Promise<unknown> => {
    const mutation = saveRef.current as {
      mutateAsync?: (v: typeof vars) => Promise<unknown>;
      mutate?: (
        v: typeof vars,
        options?: {
          onSuccess?: (data: unknown) => void;
          onError?: (error: unknown) => void;
        },
      ) => void;
    };
    if (typeof mutation.mutateAsync === "function") {
      return mutation.mutateAsync(vars);
    }
    return new Promise((resolve, reject) => {
      mutation.mutate?.(vars, {
        onSuccess: (data) => resolve(data),
        onError: reject,
      });
    });
  };

  // Base list for a PATCH: when the latest prop's note still matches what
  // the server last acknowledged for us, its rev is fresh and safe to use.
  // When it has diverged (an external edit, or a prop that has not caught
  // up with our own save yet), fall back to the rev tracked from our last
  // success — still our base rev, so a genuine external conflict 412s
  // instead of being silently overwritten.
  const resolveBaseList = (state: ListNoteSaveState): TaskList => {
    const latest = state.list;
    if ((latest.headerNote ?? "") === state.saved) {
      // The tracked rev from our last success wins when newer (the prop
      // can lag or echo an optimistic value with a pre-save rev).
      if (typeof latest.rev === "number") {
        state.rev = Math.max(state.rev, latest.rev);
      }
      return state.rev === latest.rev
        ? latest
        : { ...latest, rev: state.rev };
    }
    return { ...latest, rev: state.rev };
  };

  const isCurrentState = (state: ListNoteSaveState) =>
    stateRef.current === state && !state.detached;

  // Serialized, coalescing save loop for one list's state. Returns the
  // in-flight promise when a save is already running: that loop re-reads
  // the state's latest draft after each PATCH settles.
  const pumpSaveState = (state: ListNoteSaveState): Promise<boolean> => {
    if (state.pumping) return state.pumping;
    const run = async (): Promise<boolean> => {
      let ok = true;
      for (;;) {
        const draft = state.draft;
        const nextCollapsed = state.collapsed;
        const patchNote = draft.trim() ? draft : null;
        if (
          patchNote === (state.saved || null) &&
          nextCollapsed === state.savedCollapsed
        ) {
          break;
        }
        const seq = ++state.seq;
        if (isCurrentState(state)) setStatus("saving");
        try {
          const updated = await runSaveMutation({
            list: resolveBaseList(state),
            patch: {
              headerNote: patchNote,
              headerNoteCollapsed: nextCollapsed,
            },
          });
          if (seq === state.seq) {
            state.saved = patchNote ?? "";
            state.savedCollapsed = nextCollapsed;
            const rev = (updated as TaskList | undefined)?.rev;
            if (typeof rev === "number") state.rev = rev;
          }
        } catch {
          ok = false;
          if (isCurrentState(state)) setStatus("idle");
          break;
        }
      }
      if (
        ok &&
        isCurrentState(state) &&
        state.draft.trim() === state.saved.trim() &&
        state.collapsed === state.savedCollapsed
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

  // Flush without forcing a status write when there is nothing to save.
  // An in-flight pump is joined (it re-reads the latest draft), never
  // duplicated.
  const flushSaveState = (state: ListNoteSaveState): Promise<boolean> => {
    if (state.pumping) return state.pumping;
    const patchNote = state.draft.trim() ? state.draft : null;
    if (
      patchNote === (state.saved || null) &&
      state.collapsed === state.savedCollapsed
    ) {
      return Promise.resolve(true);
    }
    return pumpSaveState(state);
  };

  const clearSaveTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  // Expanded notes show the FULL text: grow the textarea to its content
  // height instead of capping it (a fixed max-height severed the last
  // wrapped line mid-glyph at narrow widths, where one saved line wraps
  // to several visual lines). The collapse control already exists, so
  // internal scrolling is not needed here.
  useEffect(() => {
    const input = textareaRef.current;
    if (!input || collapsed) return;
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight + 2}px`;
  }, [collapsed, value]);

  useEffect(() => {
    const prev = stateRef.current;
    // Only a different list resets the editor; in-place saves do not.
    if (prev.id === list.id) return;
    clearSaveTimer();
    prev.detached = true;
    void flushSaveState(prev);
    stateRef.current = freshSaveState(list);
    setValue(list.headerNote ?? "");
    setCollapsed(Boolean(list.headerNoteCollapsed));
    setEditing(false);
    setStatus("idle");
    // Reset only on list change; the save-state object in stateRef is the live source.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list.id]);

  useEffect(() => {
    if (editing) return;
    const state = stateRef.current;
    if (state.id !== list.id) return;
    const incoming = list.headerNote ?? "";
    if (incoming === state.saved) return;
    // An in-flight save owns the draft; the prop will match what it saved
    // (or a later prop change re-syncs here once the pump settles).
    if (state.pumping) return;
    state.saved = incoming;
    state.draft = incoming;
    setValue(incoming);
  }, [editing, list.headerNote, list.id]);

  // Unmount must not silently drop a still-debounced draft: flush it now
  // (detached, so no setState lands after unmount).
  useEffect(
    () => () => {
      clearSaveTimer();
      const state = stateRef.current;
      state.detached = true;
      void flushSaveState(state);
    },
    // Refs are the live source; the first render's helper reads them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const persist = (next: string, nextCollapsed: boolean) => {
    const state = stateRef.current;
    state.draft = next;
    state.collapsed = nextCollapsed;
    clearSaveTimer();
    setStatus("saving");
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void pumpSaveState(state);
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
          className="touch-min-44 inline-flex min-h-8 items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-faint hover:text-ink-soft"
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
              className="chip touch-reveal-visible opacity-100 transition-opacity focus-visible:opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100"
              onClick={() => {
                void (async () => {
                  clearSaveTimer();
                  await flushSaveState(stateRef.current);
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
          ref={textareaRef}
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
          rows={Math.max(3, value.split("\n").length + 1)}
          maxLength={100_000}
          placeholder="Context for this list: the goal, the meeting, the loose thread…"
          aria-label={`List note for ${listDisplayName(list)}`}
          className="block w-full resize-none overflow-y-hidden border-0 border-t border-hairline bg-transparent px-3 py-2 text-13 leading-relaxed text-ink-soft outline-none placeholder:text-faint"
        />
      )}
    </section>
  );
}
