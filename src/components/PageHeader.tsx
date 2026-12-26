import * as React from "react";
import { BookOpen } from "lucide-react";
import { cn } from "@/lib/utils";

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "paper-card flex flex-col items-center justify-center px-6 py-16 text-center",
        className,
      )}
    >
      <div className="mb-5 grid h-16 w-16 place-items-center rounded-[22px] bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]">
        {icon ?? <BookOpen className="h-7 w-7" />}
      </div>
      <h3 className="text-base font-semibold text-[var(--ux-ink)]">{title}</h3>
      {description && (
        <p className="mt-2 max-w-md text-sm leading-relaxed text-[var(--ux-ink-2)]">
          {description}
        </p>
      )}
      {action && <div className="mt-6 flex flex-wrap justify-center gap-2">{action}</div>}
    </div>
  );
}