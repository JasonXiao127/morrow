import type { ReactNode } from "react";
import { ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";

export function Panel({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <section className="rounded-md border border-hairline bg-surface p-4 md:p-5">
      <h3 className="text-13 font-semibold text-ink">{title}</h3>
      {description ? (
        <p className="mt-1 text-12 leading-relaxed text-muted">{description}</p>
      ) : null}
      <div className="mt-4">{children}</div>
    </section>
  );
}

export function OwnerOnlyNotice({ title }: { title: string }) {
  return (
    <div className="space-y-4">
      <div>
        <h2 className="serif text-22">{title}</h2>
        <p className="mt-1 text-13 text-muted">
          This section changes workspace-global settings, so only the owner can
          open it. Your tasks, lists, sharing, capture tokens, and devices keep
          working normally.
        </p>
      </div>
      <Panel title="Owner only">
        <div className="flex items-start gap-2 text-13 leading-relaxed text-muted">
          <ShieldCheck
            className="mt-0.5 h-4 w-4 shrink-0 text-muted"
            aria-hidden="true"
          />
          <p>
            Ask the workspace owner if a global setting needs to change. The
            server enforces this even if this page is opened directly.
          </p>
        </div>
      </Panel>
    </div>
  );
}

export function Row({
  label,
  value,
  status,
}: {
  label: string;
  value: ReactNode;
  status?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-hairline py-2.5 text-13 last:border-b-0">
      <span className="w-full shrink-0 text-muted sm:w-40">{label}</span>
      <span className="min-w-0 flex-1 text-ink-soft">{value}</span>
      {status}
    </div>
  );
}

export function StatusPill({
  tone,
  children,
}: {
  tone: "success" | "warning" | "danger" | "muted";
  children: ReactNode;
}) {
  const tones = {
    success: "border-success/30 bg-success-soft text-success",
    warning: "border-warning/30 bg-warning-soft text-warning",
    danger: "border-danger/30 bg-danger-soft text-danger",
    muted: "border-hairline bg-canvas text-muted",
  } as const;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-12 font-semibold",
        tones[tone],
      )}
    >
      <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
      {children}
    </span>
  );
}
