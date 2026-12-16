import * as React from "react";
import { cn } from "@/lib/utils";

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  variant?: "default" | "secondary" | "outline" | "success" | "warning" | "error" | "info" | "accent";
}

/**
 * KFS status: an 8px lamp + a word in sentence case. No pills, no fills,
 * no icons. The old variant names are kept as API; each maps to a lamp:
 * success/default/accent -> ok, warning -> paused, error -> danger,
 * info -> dev, secondary/outline -> soon.
 */
const VARIANT_LAMP: Record<NonNullable<BadgeProps["variant"]>, string> = {
  default: "lamp-ok",
  accent: "lamp-ok",
  success: "lamp-ok",
  warning: "lamp-paused",
  error: "lamp-danger",
  info: "lamp-dev",
  secondary: "lamp-soon",
  outline: "lamp-soon",
};

export function Badge({ className, variant = "default", children, ...props }: BadgeProps) {
  return (
    <span
      className={cn("status-line", className)}
      {...props}
    >
      <span className={cn("lamp", VARIANT_LAMP[variant])} aria-hidden="true" />
      {children}
    </span>
  );
}
