import type { ReactNode } from "react";

export function EmptyState({
  icon,
  title,
  description,
  action,
  compact = false,
}: {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
}) {
  return (
    <div
      className={
        compact
          ? "flex flex-col items-center px-6 py-10 text-center"
          : "empty-state-card paper-dots flex flex-col items-center px-6 py-12 text-center"
      }
    >
      {icon ? (
        <div className="empty-state-emblem mb-4">{icon}</div>
      ) : null}
      <h2 className="serif-italic text-22 text-ink">{title}</h2>
      {description ? (
        <p className="mt-2 max-w-sm text-13 leading-relaxed text-muted">
          {description}
        </p>
      ) : null}
      {action ? <div className="mt-5">{action}</div> : null}
    </div>
  );
}
