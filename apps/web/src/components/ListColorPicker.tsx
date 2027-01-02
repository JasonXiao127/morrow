import { useRef, type KeyboardEvent } from "react";
import { cn } from "@/lib/utils";

const COLORS = [
  { id: "persimmon", label: "Persimmon" },
  { id: "moss", label: "Moss" },
  { id: "ochre", label: "Ochre" },
  { id: "slate", label: "Slate" },
  { id: "plum", label: "Plum" },
  { id: "rose", label: "Rose" },
] as const;

export function ListColorPicker({
  value,
  onChange,
  label = "Color",
  ariaLabel = "List color",
  className,
}: {
  value: string;
  onChange: (color: string) => void;
  label?: string;
  ariaLabel?: string;
  className?: string;
}) {
  const colorRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleColorKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % COLORS.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + COLORS.length) % COLORS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = COLORS.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const next = COLORS[nextIndex];
    if (!next) return;
    onChange(next.id);
    colorRefs.current[nextIndex]?.focus();
  };

  return (
    <fieldset className={className}>
      <legend className="field-label">{label}</legend>
      <div
        role="radiogroup"
        aria-label={ariaLabel}
        className="flex flex-wrap gap-1.5"
      >
        {COLORS.map((option, index) => {
          const active = value === option.id;
          return (
            <button
              key={option.id}
              ref={(node) => {
                colorRefs.current[index] = node;
              }}
              type="button"
              role="radio"
              aria-checked={active}
              tabIndex={active ? 0 : -1}
              data-list-color={option.id}
              aria-label={option.label}
              className={cn(
                "flex h-11 w-11 items-center justify-center rounded-md border border-transparent hover:bg-selection",
                active &&
                  "ring-2 ring-accent ring-offset-2 ring-offset-canvas",
              )}
              onClick={() => onChange(option.id)}
              onKeyDown={(event) => handleColorKeyDown(event, index)}
            >
              <span className="list-dot h-4 w-4" aria-hidden="true" />
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}
