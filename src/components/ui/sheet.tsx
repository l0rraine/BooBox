import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "motion/react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { registerBackInterceptor } from "@/lib/backNavigation";

// 嵌套 Sheet 时，Escape 只关闭最顶层打开的弹层。
const openSheetIds: string[] = [];

/**
 * 统一弹层：移动端从底部升起（圆角顶部），桌面端居中卡片。
 */
export function Sheet({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  className,
}: {
  open: boolean;
  onClose: () => void;
  title?: string;
  description?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  className?: string;
}) {
  const sheetId = useId();
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // 非全屏底部弹层统一消费一次返回：只关闭弹层，不退到上一级页面。
  useEffect(() => {
    if (!open) return;
    openSheetIds.push(sheetId);
    const removeBack = registerBackInterceptor(() => {
      onCloseRef.current();
      return true;
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (openSheetIds[openSheetIds.length - 1] !== sheetId) return;
      event.preventDefault();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      removeBack();
      window.removeEventListener("keydown", onKeyDown);
      const index = openSheetIds.lastIndexOf(sheetId);
      if (index >= 0) openSheetIds.splice(index, 1);
    };
  }, [open, sheetId]);

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-[70] flex items-end justify-center md:items-center"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
        >
          <div
            className="absolute inset-0 bg-[rgba(20,16,10,0.45)]"
            onClick={onClose}
            aria-hidden
          />
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-labelledby={title ? titleId : undefined}
            initial={{ y: 40, opacity: 0, scale: 0.98 }}
            animate={{ y: 0, opacity: 1, scale: 1 }}
            exit={{ y: 30, opacity: 0, scale: 0.98 }}
            transition={{ type: "spring", stiffness: 420, damping: 36 }}
            className={cn(
              "relative z-10 flex min-w-0 max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-[28px] border border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-ink)] shadow-[var(--ux-shadow-float)] md:max-w-[520px] md:rounded-[26px]",
              className,
            )}
          >
            <div className="mx-auto mt-2.5 h-1 w-9 shrink-0 rounded-full bg-[var(--ux-line-2)] md:hidden" />
            {(title || description) && (
              <div className="flex shrink-0 items-start gap-3 px-5 pb-2 pt-3 md:px-6 md:pt-5">
                <div className="min-w-0 flex-1">
                  {title && (
                    <h3
                      id={titleId}
                      className="text-[17px] font-semibold tracking-tight text-[var(--ux-ink)]"
                    >
                      {title}
                    </h3>
                  )}
                  {description && (
                    <p className="mt-1 text-xs leading-relaxed text-[var(--ux-ink-2)]">
                      {description}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  aria-label="关闭"
                  onClick={onClose}
                  className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[var(--ux-surface-2)] text-[var(--ux-ink-2)] transition-colors hover:text-[var(--ux-ink)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}
            <div className="scroll-area min-h-0 min-w-0 overflow-x-hidden overflow-y-auto overscroll-contain [overflow-wrap:anywhere] px-5 pb-[max(20px,env(safe-area-inset-bottom))] pt-2 md:px-6">{children}</div>
            {footer && (
              <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--ux-line)] px-5 pb-[max(16px,env(safe-area-inset-bottom))] pt-3 md:px-6 md:pb-5">
                {footer}
              </div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>, document.body,
  );
}

/** 输入弹层（新建/重命名分组等） */
export function PromptSheet({
  open,
  onClose,
  title,
  description,
  placeholder,
  value,
  onChange,
  confirmLabel = "确定",
  maxLength = 20,
  onConfirm,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  placeholder?: string;
  value: string;
  onChange: (v: string) => void;
  confirmLabel?: string;
  maxLength?: number;
  onConfirm: () => void;
}) {
  const can = value.trim().length > 0;
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={title}
      description={description}
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            className="h-10 rounded-full px-4 text-sm font-medium text-[var(--ux-ink-2)] hover:bg-[var(--ux-surface-2)]"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!can}
            onClick={onConfirm}
            className="h-10 rounded-full bg-[var(--ux-accent)] px-5 text-sm font-medium text-[var(--ux-on-accent)] disabled:opacity-40"
          >
            {confirmLabel}
          </button>
        </>
      }
    >
      <input
        autoFocus
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && can) onConfirm();
        }}
        maxLength={maxLength}
        placeholder={placeholder}
        className="h-12 w-full rounded-[16px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-4 text-[15px] text-[var(--ux-ink)] outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
      />
    </Sheet>
  );
}
