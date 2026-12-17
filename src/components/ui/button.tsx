import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-xl text-sm font-medium transition-all duration-200 select-none disabled:pointer-events-none disabled:opacity-45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ux-accent)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--ux-page)] active:scale-[0.975]",
  {
    variants: {
      variant: {
        default:
          "grad-bg text-[var(--ux-on-accent)] shadow-[0_8px_24px_-10px_var(--ux-accent)] hover:brightness-105 hover:shadow-[0_12px_30px_-12px_var(--ux-accent)]",
        ink: "bg-[var(--ux-ink)] text-[var(--ux-page)] hover:opacity-88",
        glass:
          "glass text-[var(--ux-ink)] hover:bg-[var(--ux-surface-2)] hover:border-[var(--ux-line-2)]",
        outline:
          "border border-[var(--ux-line-2)] bg-transparent text-[var(--ux-ink)] hover:bg-[var(--ux-surface-2)]",
        ghost:
          "bg-transparent text-[var(--ux-ink-2)] hover:bg-[var(--ux-surface-2)] hover:text-[var(--ux-ink)]",
        danger:
          "bg-[color-mix(in_srgb,var(--ux-danger)_16%,transparent)] text-[var(--ux-danger)] hover:bg-[color-mix(in_srgb,var(--ux-danger)_24%,transparent)]",
        dangerSolid: "bg-[var(--ux-danger)] text-white hover:brightness-105",
        link: "bg-transparent text-[var(--ux-accent)] underline-offset-4 hover:underline",
      },
      size: {
        xs: "h-7 rounded-lg px-2.5 text-xs",
        sm: "h-8 rounded-lg px-3 text-xs",
        default: "h-10 px-4",
        lg: "h-12 rounded-2xl px-6 text-[15px]",
        icon: "h-10 w-10 p-0",
        iconSm: "h-8 w-8 rounded-lg p-0",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return (
      <Comp
        className={cn(buttonVariants({ variant, size }), className)}
        ref={ref}
        {...props}
      />
    );
  },
);
Button.displayName = "Button";

export { buttonVariants };