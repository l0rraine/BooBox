import * as React from "react";
import { cn } from "@/lib/utils";

export const Input = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(({ className, ...props }, ref) => (
  <input
    ref={ref}
    className={cn(
      "flex h-10 w-full rounded-xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.72)] px-3.5 text-sm text-[var(--ux-ink)] outline-none transition-all placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)] focus:ring-2 focus:ring-[rgb(var(--ux-accent-rgb)_/_0.22)] disabled:cursor-not-allowed disabled:opacity-50",
      className,
    )}
    {...props}
  />
));
Input.displayName = "Input";

export const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(({ className, ...props }, ref) => (
  <textarea
    ref={ref}
    className={cn(
      "flex min-h-28 w-full resize-y rounded-xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.72)] px-3.5 py-2.5 text-sm leading-relaxed text-[var(--ux-ink)] outline-none transition-all placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)] focus:ring-2 focus:ring-[rgb(var(--ux-accent-rgb)_/_0.22)] disabled:cursor-not-allowed disabled:opacity-50",
      className,
    )}
    {...props}
  />
));
Textarea.displayName = "Textarea";

export function Label({
  className,
  ...props
}: React.LabelHTMLAttributes<HTMLLabelElement>) {
  return (
    <label
      className={cn("text-xs font-medium tracking-wide text-[var(--ux-ink-2)]", className)}
      {...props}
    />
  );
}