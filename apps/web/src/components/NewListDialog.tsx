import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { apiErrorMessage } from "@/api";
import { useCreateList } from "@/lib/queries";
import { cn, uuidv7 } from "@/lib/utils";
import { DialogFrame } from "./DialogFrame";

const COLORS = [
  { id: "persimmon", label: "Persimmon" },
  { id: "moss", label: "Moss" },
  { id: "ochre", label: "Ochre" },
  { id: "slate", label: "Slate" },
  { id: "plum", label: "Plum" },
  { id: "rose", label: "Rose" },
] as const;

export function NewListDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [name, setName] = useState("");
  const [color, setColor] = useState<string>("persimmon");
  const [mode, setMode] = useState<"tasks" | "checklist">("tasks");
  const [error, setError] = useState<string | null>(null);
  const createList = useCreateList();

  useEffect(() => {
    if (open) {
      setName("");
      setColor("persimmon");
      setMode("tasks");
      setError(null);
    }
  }, [open]);

  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Give the list a name.");
      return;
    }
    setError(null);
    try {
      await createList.mutateAsync({
        id: uuidv7(),
        name: trimmed,
        color,
        mode,
      });
      onOpenChange(false);
    } catch (submitError) {
      setError(apiErrorMessage(submitError));
    }
  };

  return (
    <DialogFrame
      open={open}
      onOpenChange={onOpenChange}
      title="New list"
      description="Group reminders by context or project."
    >
      <form
        className="p-5 md:p-6"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="serif text-22">New list</h2>
            <p className="mt-1 text-13 text-muted">
              A quiet home for related things.
            </p>
          </div>
          <button
            type="button"
            className="icon-btn -mr-2 -mt-2"
            aria-label="Close"
            onClick={() => onOpenChange(false)}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="mt-5">
          <label htmlFor="list-name" className="field-label">
            Name
          </label>
          <input
            id="list-name"
            className="input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Errands, Studio, Garden…"
            autoFocus
            maxLength={120}
          />
        </div>

        <fieldset className="mt-5">
          <legend className="field-label">Colour</legend>
          <div
            role="radiogroup"
            aria-label="List colour"
            className="flex flex-wrap gap-1.5"
          >
            {COLORS.map((option) => {
              const active = color === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  data-list-color={option.id}
                  aria-label={option.label}
                  className={cn(
                    "flex h-11 w-11 items-center justify-center rounded-md border border-transparent hover:bg-selection",
                    active &&
                      "ring-2 ring-accent ring-offset-2 ring-offset-canvas",
                  )}
                  onClick={() => setColor(option.id)}
                >
                  <span className="list-dot h-4 w-4" aria-hidden="true" />
                </button>
              );
            })}
          </div>
        </fieldset>

        <fieldset className="mt-5">
          <legend className="field-label">Style</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            <button
              type="button"
              className="rounded-md border border-hairline-strong bg-canvas px-3 py-2 text-left text-13 text-ink data-[active=true]:border-accent data-[active=true]:bg-accent-soft"
              data-active={mode === "tasks"}
              aria-pressed={mode === "tasks"}
              onClick={() => setMode("tasks")}
            >
              <span className="block font-semibold">Task list</span>
              <span className="mt-0.5 block text-12 text-muted">
                Full reminder rows with dates and notes.
              </span>
            </button>
            <button
              type="button"
              className="rounded-md border border-hairline-strong bg-canvas px-3 py-2 text-left text-13 text-ink data-[active=true]:border-accent data-[active=true]:bg-accent-soft"
              data-active={mode === "checklist"}
              aria-pressed={mode === "checklist"}
              onClick={() => setMode("checklist")}
            >
              <span className="block font-semibold">Checklist</span>
              <span className="mt-0.5 block text-12 text-muted">
                Compact rows, continuous add, clear checked.
              </span>
            </button>
          </div>
        </fieldset>

        {error ? (
          <p role="alert" className="mt-4 text-13 text-danger">
            {error}
          </p>
        ) : null}

        <div className="mt-6 flex justify-end gap-2">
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
            disabled={createList.isPending}
            aria-busy={createList.isPending}
          >
            {createList.isPending ? "Adding…" : "Add list"}
          </button>
        </div>
      </form>
    </DialogFrame>
  );
}
