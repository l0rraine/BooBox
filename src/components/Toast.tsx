import { AnimatePresence, motion } from "motion/react";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { useToastStore } from "@/store/toast";

export function ToastViewport() {
  const { toasts, dismiss } = useToastStore();
  return (
    <div className="pointer-events-none fixed inset-x-0 top-[max(calc(var(--android-status-bar,0px)+14px),calc(env(safe-area-inset-top,0px)+14px))] z-[10000] flex flex-col items-center gap-2 px-4 md:inset-x-auto md:right-6 md:top-5 md:items-end">
      <AnimatePresence>
        {toasts.map((t) => (
          <motion.div
            key={t.id}
            role={t.kind === "error" ? "alert" : "status"}
            aria-live={t.kind === "error" ? "assertive" : "polite"}
            aria-atomic="true"
            initial={{ opacity: 0, y: -12, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.96 }}
            transition={{ duration: 0.25, ease: [0.2, 0.8, 0.2, 1] }}
            className="pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-[18px] border border-[var(--ux-line)] bg-[var(--ux-surface)] px-4 py-3 shadow-[var(--ux-shadow-float)]"
          >
            <span className="mt-0.5 shrink-0">
              {t.kind === "success" && (
                <CheckCircle2 className="h-4 w-4 text-[var(--ux-mint)]" />
              )}
              {t.kind === "error" && (
                <AlertCircle className="h-4 w-4 text-[var(--ux-danger)]" />
              )}
              {t.kind === "info" && (
                <Info className="h-4 w-4 text-[var(--ux-accent)]" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-[var(--ux-ink)]">{t.title}</p>
              {t.description && (
                <p className="mt-0.5 break-words text-xs leading-relaxed text-[var(--ux-ink-2)]">
                  {t.description}
                </p>
              )}
            </div>
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => dismiss(t.id)}
              className="rounded-md p-1 text-[var(--ux-ink-3)] transition-colors hover:bg-[var(--ux-surface-2)] hover:text-[var(--ux-ink)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}
