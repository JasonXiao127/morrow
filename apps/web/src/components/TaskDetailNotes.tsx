import { useEffect, useRef, useState } from "react";
import { FileText, Pencil, Sparkles, Wand2 } from "lucide-react";
import type { Task } from "@/api";
import { cn } from "@/lib/utils";
import { Markdown } from "./Markdown";
import type { ShellActions } from "./shell-context";
import type { useUpdateTask } from "@/lib/queries";

/**
 * Per-task inline-note save state. Autosaves are serialized through
 * `pumping`: while one PATCH is in flight, further typing only updates
 * `draft`, and the pump loop re-reads it after the in-flight PATCH settles —
 * so saves coalesce to the latest text with the rev returned by the
 * previous success instead of firing concurrent PATCHes with a stale rev
 * (self-inflicted 412s, first-completion status overwriting "Saving…").
 * `seq` is monotonic per state; a response only applies to `saved` when it
 * is still the latest issued. The state object outlives a task switch
 * (the switch effect detaches and flushes it), so pending text always
 * lands on the task it was typed for while its callbacks can no longer
 * touch the new task's editor.
 */
interface NoteSaveState {
  id: string;
  draft: string;
  saved: string;
  rev: number;
  task: Task;
  seq: number;
  pumping: Promise<boolean> | null;
  detached: boolean;
  /** Latest task snapshot returned by a successful note PATCH. */
  lastSavedTask: Task | null;
  /** Monotonic cancellation token: bumped by Cancel while a save may run. */
  generation: number;
  /** Generation that was explicitly cancelled; cleared by a new edit. */
  cancelledGeneration: number | null;
}

export function useTaskNoteEditor({
  task,
  updateTask,
  shell,
}: {
  task: Task;
  updateTask: ReturnType<typeof useUpdateTask>;
  shell: ShellActions;
}) {
  const [noteEditing, setNoteEditing] = useState(false);
  const [noteDraft, setNoteDraft] = useState(task.notes ?? "");
  const [noteError, setNoteError] = useState<string | null>(null);
  const [noteStatus, setNoteStatus] = useState<"idle" | "saving" | "saved">(
    "idle",
  );
  const [noteFocused, setNoteFocused] = useState(false);
  const skipNextBlurFlushRef = useRef(false);
  const blurSuppressionTimer = useRef<number | null>(null);
  const noteTimer = useRef<number | null>(null);
  const noteSavedRef = useRef(task.notes ?? "");
  const noteStateRef = useRef<NoteSaveState>({
    id: task.id,
    draft: task.notes ?? "",
    saved: task.notes ?? "",
    rev: typeof task.rev === "number" ? task.rev : 0,
    task,
    seq: 0,
    pumping: null,
    detached: false,
    lastSavedTask: null,
    generation: 0,
    cancelledGeneration: null,
  });
  const updateTaskRef = useRef(updateTask);
  updateTaskRef.current = updateTask;
  // Latest same-task prop snapshot for the save pump; a different task's
  // prop never overwrites the outgoing state (switch effect owns handoff).
  if (noteStateRef.current.id === task.id) {
    noteStateRef.current.task = task;
  }
  const noteRef = useRef<HTMLTextAreaElement>(null);

  const clearNoteTimer = () => {
    if (noteTimer.current !== null) {
      window.clearTimeout(noteTimer.current);
      noteTimer.current = null;
    }
  };

  const clearBlurSuppression = () => {
    skipNextBlurFlushRef.current = false;
    if (blurSuppressionTimer.current !== null) {
      window.clearTimeout(blurSuppressionTimer.current);
      blurSuppressionTimer.current = null;
    }
  };

  const isCurrentNoteState = (state: NoteSaveState) =>
    noteStateRef.current === state && !state.detached;

  // Base task for a note PATCH: when the latest prop's notes still match
  // what the server last acknowledged for us, its rev is fresh and safe to
  // use — except the prop can be the mutation's optimistic echo (new
  // notes, pre-save rev) rendered before the first PATCH settled, so the
  // tracked rev from our last success always wins when it is newer. When
  // the notes have diverged (a genuine external edit, or a prop that has
  // not caught up with our own save yet), fall back to the tracked rev —
  // still our base rev, so a real conflict 412s and surfaces as an error
  // instead of being silently overwritten.
  const resolveNoteBaseTask = (state: NoteSaveState): Task => {
    const latest = state.task;
    if ((latest.notes ?? "") === state.saved) {
      if (typeof latest.rev === "number") {
        state.rev = Math.max(state.rev, latest.rev);
      }
      return state.rev === latest.rev
        ? latest
        : { ...latest, rev: state.rev };
    }
    return { ...latest, rev: state.rev };
  };

  // Serialized, coalescing save loop for one task's note state. Returns the
  // in-flight promise when a save is already running: that loop re-reads
  // the state's latest draft after each PATCH settles. Resolves `false`
  // (with the error already surfaced, draft intact) when a PATCH fails.
  const pumpNoteState = (state: NoteSaveState): Promise<boolean> => {
    if (state.pumping) {
      const active = state.pumping;
      const generation = state.generation;
      return active.then((ok) => {
        if (!ok || state.generation !== generation) return ok;
        if (state.pumping) return state.pumping;
        if (state.cancelledGeneration === state.generation) return ok;
        const trimmed = state.draft.trim() ? state.draft : null;
        if (trimmed === (state.saved || null)) return ok;
        // A newer edit generation raced an older pump that just settled;
        // start a fresh pump for the live draft.
        return pumpNoteState(state);
      });
    }
    const generation = state.generation;
    const run = async (): Promise<boolean> => {
      let ok = true;
      for (;;) {
        // Cancel during an in-flight PATCH must stop any later draft from
        // being persisted once that request settles.
        if (state.generation !== generation) break;
        const content = state.draft;
        const trimmed = content.trim() ? content : null;
        if (trimmed === (state.saved || null)) break;
        const seq = ++state.seq;
        if (isCurrentNoteState(state)) {
          setNoteError(null);
          setNoteStatus("saving");
        }
        try {
          const result = await updateTaskRef.current.mutateAsync({
            task: resolveNoteBaseTask(state),
            patch: { notes: trimmed },
            silent: true,
          });
          if (seq === state.seq) {
            state.saved = trimmed ?? "";
            const rev = (result as { rev?: unknown } | undefined)?.rev;
            if (typeof rev === "number") state.rev = rev;
            if (result && typeof result === "object") {
              state.lastSavedTask = result as Task;
            }
            if (noteStateRef.current === state) {
              noteSavedRef.current = state.saved;
            }
          }
        } catch (err) {
          ok = false;
          if (
            isCurrentNoteState(state) &&
            state.generation === generation
          ) {
            setNoteStatus("idle");
            setNoteError(
              err instanceof Error ? err.message : "Could not save the note.",
            );
          }
          break;
        }
      }
      if (state.cancelledGeneration === state.generation) {
        // Discard text typed after the in-flight save started; the cancelled
        // editor must not leave a stale draft behind for a later flush.
        state.draft = state.saved;
        if (noteStateRef.current === state) {
          noteSavedRef.current = state.saved;
          setNoteDraft(state.draft);
        }
      }
      if (
        ok &&
        state.cancelledGeneration !== state.generation &&
        isCurrentNoteState(state) &&
        (state.draft.trim() ? state.draft : null) === (state.saved || null)
      ) {
        setNoteStatus("saved");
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
  const flushNoteState = (state: NoteSaveState): Promise<boolean> => {
    if (!state.pumping) {
      const trimmed = state.draft.trim() ? state.draft : null;
      if (trimmed === (state.saved || null)) return Promise.resolve(true);
    }
    return pumpNoteState(state);
  };

  // Keep the inline note draft in sync with the task prop (SSE, undo, and the
  // full edit form all update the same cached task). Skipped while a save
  // is in flight: the pump owns `saved`/draft until it settles, at which
  // point the prop either matches what was saved or a later prop change
  // re-syncs here. This also keeps a failed save's error visible — the
  // editor stays open on failure, so this effect does not run — instead of
  // the close-then-reset path silently discarding the draft.
  useEffect(() => {
    if (noteEditing || noteFocused) return;
    const state = noteStateRef.current;
    if (state.id !== task.id) return;
    if (state.pumping) return;
    // A dirty draft means a debounced/in-flight/failed local edit owns the
    // textarea; an external rev bump (complete/snooze/SSE) must not wipe it.
    if (state.draft !== state.saved) return;
    state.draft = task.notes ?? "";
    state.saved = task.notes ?? "";
    if (typeof task.rev === "number") state.rev = task.rev;
    noteSavedRef.current = state.saved;
    setNoteDraft(state.draft);
    setNoteError(null);
  }, [noteEditing, noteFocused, task.id, task.notes, task.rev]);

  useEffect(() => {
    if (!noteEditing) return;
    const input = noteRef.current;
    if (!input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, [noteEditing]);

  // Unmount (panel close, breakpoint remount aside, navigation) must not
  // silently drop a still-debounced draft: flush it now, detached so no
  // setState lands after unmount.
  useEffect(
    () => () => {
      clearNoteTimer();
      clearBlurSuppression();
      const state = noteStateRef.current;
      state.detached = true;
      void flushNoteState(state);
    },
    // Refs are the live source; the first render's helper reads them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    const prev = noteStateRef.current;
    if (prev.id !== task.id) {
      // Flush the outgoing task's pending note to that task first.
      clearNoteTimer();
      prev.detached = true;
      void flushNoteState(prev);
      noteStateRef.current = {
        id: task.id,
        draft: task.notes ?? "",
        saved: task.notes ?? "",
        rev: typeof task.rev === "number" ? task.rev : 0,
        task,
        seq: 0,
        pumping: null,
        detached: false,
        lastSavedTask: null,
        generation: 0,
        cancelledGeneration: null,
      };
      noteSavedRef.current = task.notes ?? "";
      setNoteDraft(task.notes ?? "");
    }
    setNoteEditing(false);
    setNoteFocused(false);
    clearBlurSuppression();
    setNoteError(null);
    setNoteStatus("idle");
  }, [task.id]);

  // Leaving the inline note for the full form must not drop a pending
  // debounced note save; return the flush promise (null when already clean)
  // so beginEdit can wait and seed the form from the fresh revision.
  const leaveNoteForFullEdit = (): Promise<{
    ok: boolean;
    task: Task;
    notes: string;
  }> | null => {
    clearNoteTimer();
    clearBlurSuppression();
    setNoteEditing(false);
    const state = noteStateRef.current;
    if (!state.pumping) {
      const trimmed = state.draft.trim() ? state.draft : null;
      if (trimmed === (state.saved || null)) return null;
    }
    return flushNoteState(state).then((ok) => ({
      ok,
      task: state.lastSavedTask ?? state.task,
      notes: ok ? state.saved : state.draft,
    }));
  };

  const beginNoteEdit = () => {
    clearBlurSuppression();
    const state = noteStateRef.current;
    state.cancelledGeneration = null;
    state.task = task;
    state.draft = task.notes ?? "";
    state.saved = task.notes ?? "";
    if (typeof task.rev === "number") state.rev = task.rev;
    noteSavedRef.current = state.saved;
    setNoteDraft(state.draft);
    setNoteError(null);
    setNoteStatus("idle");
    setNoteEditing(true);
  };

  const cancelNoteEdit = () => {
    clearNoteTimer();
    clearBlurSuppression();
    const state = noteStateRef.current;
    // Cancel tokens the active generation so the pump stops after any
    // already-sent PATCH settles instead of saving text typed later.
    state.generation += 1;
    state.cancelledGeneration = state.generation;
    if (!state.pumping) {
      state.draft = task.notes ?? "";
      setNoteDraft(task.notes ?? "");
    } else {
      // The in-flight save still owns `saved`; once it settles the pump
      // resets draft to the acknowledged content.
      state.draft = state.saved;
      setNoteDraft(state.saved);
    }
    setNoteEditing(false);
    setNoteError(null);
    setNoteStatus("idle");
  };

  // Immediate (non-debounced) persist through the serialized pump. Resolves
  // `false` when the PATCH failed; the error is already in `noteError` and
  // the draft is untouched, so callers can keep the editor open.
  const persistNote = async (next?: string): Promise<boolean> => {
    const state = noteStateRef.current;
    if (typeof next === "string") state.draft = next;
    clearNoteTimer();
    return pumpNoteState(state);
  };

  const saveNote = async () => {
    clearBlurSuppression();
    const ok = await persistNote(noteStateRef.current.draft);
    // Only close on success. On failure the editor stays open with the
    // error visible and the draft intact for retry/cancel.
    if (ok) setNoteEditing(false);
  };

  const openHermesForNote = async (prompt: string) => {
    clearNoteTimer();
    await flushNoteState(noteStateRef.current);
    shell.openHermesWithPrompt(prompt);
  };

  const scheduleNoteSave = (next: string) => {
    const state = noteStateRef.current;
    state.draft = next;
    setNoteDraft(next);
    clearNoteTimer();
    setNoteStatus("saving");
    noteTimer.current = window.setTimeout(() => {
      noteTimer.current = null;
      void pumpNoteState(state);
    }, 500);
  };

  const suppressNextBlurFlush = () => {
    skipNextBlurFlushRef.current = true;
    if (blurSuppressionTimer.current !== null) {
      window.clearTimeout(blurSuppressionTimer.current);
    }
    // If the textarea was already blurred (e.g. Tab to Cancel, then mouse
    // Save), no blur event will consume the one-shot flag; clear it after
    // the current pointer event so it cannot swallow a later real blur.
    blurSuppressionTimer.current = window.setTimeout(() => {
      blurSuppressionTimer.current = null;
      skipNextBlurFlushRef.current = false;
    }, 0);
  };

  const handleNoteBlur = (event?: {
    relatedTarget?: EventTarget | null;
  }) => {
    setNoteFocused(false);
    clearNoteTimer();
    const suppressed = skipNextBlurFlushRef.current;
    clearBlurSuppression();
    const target = event?.relatedTarget;
    if (
      suppressed ||
      (target instanceof Element &&
        target.closest("[data-note-actions]"))
    ) {
      // Focus moved to Save/Cancel in the note footer (or pointer down there
      // before blur): those handlers own the decision (Save persists; Cancel
      // must discard without an auto-save).
      return;
    }
    const state = noteStateRef.current;
    if (state.draft !== state.saved) void flushNoteState(state);
  };

  return {
    noteEditing,
    noteDraft,
    noteError,
    noteStatus,
    noteFocused,
    setNoteFocused,
    noteRef,
    clearNoteTimer,
    leaveNoteForFullEdit,
    beginNoteEdit,
    cancelNoteEdit,
    persistNote,
    saveNote,
    openHermesForNote,
    scheduleNoteSave,
    handleNoteBlur,
    suppressNextBlurFlush,
  };
}

export function TaskDetailNotesSection({
  task,
  variant,
  editing,
  updateTaskPending,
  onClose,
  notes,
}: {
  task: Task;
  variant: "inspector" | "page";
  editing: boolean;
  updateTaskPending: boolean;
  onClose?: () => void;
  notes: ReturnType<typeof useTaskNoteEditor>;
}) {
  const {
    noteEditing,
    noteDraft,
    noteError,
    noteStatus,
    noteFocused,
    setNoteFocused,
    noteRef,
    clearNoteTimer,
    beginNoteEdit,
    cancelNoteEdit,
    persistNote,
    saveNote,
    openHermesForNote,
    scheduleNoteSave,
    handleNoteBlur,
    suppressNextBlurFlush,
  } = notes;

  return (
    <section className="mt-7" aria-labelledby="task-notes-heading">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <div className="min-w-0">
          <h3 id="task-notes-heading" className="label-caps shrink-0">
            Notes
          </h3>
          <p className="mt-0.5 text-11 text-faint">Markdown supported</p>
        </div>
        <span className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
          {noteStatus !== "idle" ? (
            <span
              className="text-11 text-faint"
              role="status"
              aria-live="polite"
            >
              {noteStatus === "saving" ? "Saving…" : "Saved"}
            </span>
          ) : null}
          {noteDraft.trim() ? (
            <>
              <button
                type="button"
                className="notes-action-btn btn btn-ghost min-h-9 px-2 text-12"
                onClick={() =>
                  void openHermesForNote(
                    `Extract tasks from the note on “${task.title}”. Preserve the note text exactly; propose create_item operations only.`,
                  )
                }
                title="Ask Hermes to propose reminders from this note"
              >
                <Wand2 className="h-3.5 w-3.5" aria-hidden="true" />
                Extract tasks
              </button>
              <button
                type="button"
                className="notes-action-btn btn btn-ghost min-h-9 px-2 text-12"
                onClick={() =>
                  void openHermesForNote(
                    `Summarize the note on “${task.title}” and what it means for today.`,
                  )
                }
                title="Ask Hermes about this note"
              >
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                Ask Hermes
              </button>
            </>
          ) : null}
          {!noteEditing && !editing && variant === "page" ? (
            <button
              type="button"
              className="notes-action-btn btn btn-ghost min-h-9 px-2 text-12"
              onClick={beginNoteEdit}
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              {task.notes ? "Edit note" : "Add note"}
            </button>
          ) : null}
        </span>
      </div>
      {variant === "inspector" && !noteFocused && noteDraft.trim() ? (
        <div
          className="cursor-text rounded-md border border-transparent bg-canvas/60 p-3 transition-colors hover:border-hairline"
          onClick={(event) => {
            if ((event.target as HTMLElement).closest("a")) return;
            setNoteFocused(true);
            window.requestAnimationFrame(() => noteRef.current?.focus());
          }}
        >
          <Markdown className="leading-relaxed">{noteDraft}</Markdown>
          <p className="mt-2 text-11 text-faint">
            Click to edit · links open normally
          </p>
        </div>
      ) : noteEditing || variant === "inspector" ? (
        <div
          className="rounded-md border border-hairline bg-canvas p-3"
          onClick={(event) => event.stopPropagation()}
        >
          <textarea
            ref={noteRef}
            className={cn(
              "w-full resize-y border-0 bg-transparent text-13 leading-relaxed outline-none placeholder:text-faint",
              variant === "inspector" ? "min-h-40" : "min-h-24",
            )}
            aria-label={`Note for ${task.title}`}
            data-escape-handled="true"
            value={noteDraft}
            maxLength={100_000}
            autoFocus={noteEditing}
            placeholder="A thought, place, or detail…"
            onFocus={() => setNoteFocused(true)}
            onBlur={handleNoteBlur}
            onChange={(event) => scheduleNoteSave(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                clearNoteTimer();
                if (variant === "inspector" && onClose) {
                  // Close only once the note actually persisted; on
                  // failure the panel (and draft) stay put.
                  void persistNote(noteDraft).then((ok) => {
                    if (ok) onClose();
                  });
                } else if (noteEditing) {
                  cancelNoteEdit();
                } else {
                  noteRef.current?.blur();
                }
              } else if (
                event.key === "Enter" &&
                (event.metaKey || event.ctrlKey)
              ) {
                event.preventDefault();
                clearNoteTimer();
                void persistNote(noteDraft);
              }
            }}
          />
          {noteError ? (
            <p role="alert" className="mt-2 text-13 text-danger">
              {noteError}
            </p>
          ) : null}
          {noteEditing && variant === "page" ? (
            <div
              className="mt-2 flex items-center justify-end gap-2"
              data-note-actions
              onMouseDown={suppressNextBlurFlush}
            >
              <button
                type="button"
                className="btn btn-ghost min-h-9 px-2 text-12"
                onClick={cancelNoteEdit}
                disabled={updateTaskPending}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary min-h-9 px-3 text-12"
                onClick={() => void saveNote()}
                disabled={updateTaskPending}
                aria-busy={updateTaskPending}
              >
                {updateTaskPending ? "Saving…" : "Save note"}
              </button>
            </div>
          ) : null}
        </div>
      ) : task.notes ? (
        <div
          className="cursor-text rounded-md border border-transparent bg-canvas/60 p-3 transition-colors hover:border-hairline"
          onClick={(event) => {
            if (editing) return;
            if ((event.target as HTMLElement).closest("a")) return;
            beginNoteEdit();
          }}
        >
          <Markdown className="leading-relaxed">{task.notes}</Markdown>
        </div>
      ) : (
        <button
          type="button"
          className="flex min-h-16 w-full items-center gap-2 rounded-md border border-dashed border-hairline px-3 text-left text-13 text-muted transition-colors hover:border-hairline-strong hover:text-ink-soft"
          onClick={beginNoteEdit}
          disabled={editing}
        >
          <FileText className="h-4 w-4" aria-hidden="true" />
          Add a note…
        </button>
      )}
    </section>
  );
}
