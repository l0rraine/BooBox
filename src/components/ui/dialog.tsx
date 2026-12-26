import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { registerBackInterceptor } from "@/lib/backNavigation";

const DialogDismissContext = React.createContext<(() => void) | null>(null);

export function Dialog({
  open,
  onOpenChange,
  children,
  ...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Root>) {
  const dismiss = React.useCallback(() => {
    onOpenChange?.(false);
  }, [onOpenChange]);
  return (
    <DialogDismissContext.Provider value={open ? dismiss : null}>
      <DialogPrimitive.Root open={open} onOpenChange={onOpenChange} {...props}>
        {children}
      </DialogPrimitive.Root>
    </DialogDismissContext.Provider>
  );
}
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;
export const DialogPortal = DialogPrimitive.Portal;

export const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay ref={ref} className={cn("dialog-overlay", className)} {...props} />
));
DialogOverlay.displayName = "DialogOverlay";

export const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    variant?: "modal" | "drawer-left" | "drawer-right";
    hideClose?: boolean;
  }
>(({ className, children, variant = "modal", hideClose = false, ...props }, ref) => {
  const dismiss = React.useContext(DialogDismissContext);
  React.useEffect(() => {
    if (!dismiss) return;
    return registerBackInterceptor(() => {
      dismiss();
      return true;
    });
  }, [dismiss]);
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        ref={ref}
        className={cn(
          "dialog-content rounded-[24px] border border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-ink)] shadow-[var(--ux-shadow-float)] focus:outline-none",
          variant === "drawer-left" && "drawer-left",
          variant === "drawer-right" && "drawer-right",
          className,
        )}
        {...props}
      >
        {children}
        {!hideClose && (
          <DialogPrimitive.Close
            aria-label="关闭"
            className="absolute right-4 top-4 z-10 grid h-8 w-8 place-items-center rounded-lg text-[var(--ux-ink-2)] transition-colors hover:bg-[var(--ux-surface-2)] hover:text-[var(--ux-ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ux-accent)]"
          >
            <X className="h-4 w-4" />
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
});
DialogContent.displayName = "DialogContent";

export function DialogHeader({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex flex-col gap-1.5 px-6 pt-6 pb-2", className)} {...props} />;
}

export const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn("text-lg font-semibold tracking-tight text-[var(--ux-ink)]", className)}
    {...props}
  />
));
DialogTitle.displayName = "DialogTitle";

export const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn("text-sm leading-relaxed text-[var(--ux-ink-2)]", className)}
    {...props}
  />
));
DialogDescription.displayName = "DialogDescription";