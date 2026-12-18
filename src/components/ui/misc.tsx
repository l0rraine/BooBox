import * as React from "react";
import { cn } from "@/lib/utils";

export function Badge({
  className,
  tone = "neutral",
  ...props
}: React.HTMLAttributes<HTMLSpanElement> & {
  tone?: "neutral" | "accent" | "mint" | "warn" | "danger";
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium leading-none",
        tone === "neutral" &&
          "bg-[var(--ux-surface-3)] text-[var(--ux-ink-2)]",
        tone === "accent" &&
          "bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]",
        tone === "mint" &&
          "bg-[rgb(var(--ux-mint-rgb)_/_0.16)] text-[var(--ux-mint)]",
        tone === "warn" &&
          "bg-[rgb(var(--ux-warn-rgb)_/_0.16)] text-[var(--ux-warn)]",
        tone === "danger" &&
          "bg-[rgb(var(--ux-danger-rgb)_/_0.16)] text-[var(--ux-danger)]",
        className,
      )}
      {...props}
    />
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("shimmer rounded-xl", className)} />;
}

export function SectionCard({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "glass rounded-3xl p-5 shadow-[0_18px_50px_-30px_rgba(0,0,0,0.6)]",
        className,
      )}
      {...props}
    />
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  className,
}: {
  value: T;
  options: { value: T; label: string; icon?: React.ReactNode }[];
  onChange: (v: T) => void;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "inline-flex flex-wrap gap-1 rounded-xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.72)] p-1",
        className,
      )}
    >
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          onClick={() => onChange(opt.value)}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-all",
            value === opt.value
              ? "bg-[var(--ux-surface)] text-[var(--ux-ink)] shadow-sm"
              : "text-[var(--ux-ink-2)] hover:text-[var(--ux-ink)]",
          )}
        >
          {opt.icon}
          {opt.label}
        </button>
      ))}
    </div>
  );
}