import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
  children,
  bordered = true,
}: {
  eyebrow?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  bordered?: boolean;
}) {
  return (
    <header
      className={cn("pb-4 md:pb-5", bordered && "border-b border-hairline")}
    >
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          {eyebrow ? (
            <div className="mb-1.5 text-13 text-muted">{eyebrow}</div>
          ) : null}
          <h1 className="display-title text-28 text-ink md:text-[2rem] md:leading-[2.25rem]">
            {title}
          </h1>
          {description ? (
            <div className="mt-2 max-w-xl text-13 text-muted">{description}</div>
          ) : null}
        </div>
        {actions ? (
          <div className="flex flex-wrap items-center gap-2">{actions}</div>
        ) : null}
      </div>
      {children}
    </header>
  );
}
