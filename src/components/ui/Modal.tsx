"use client";

import * as React from "react";
import { X } from "lucide-react";
import { Button } from "./Button";
import { cn } from "@/lib/utils";

export interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title?: string;
  description?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  size?: "sm" | "md" | "lg" | "xl";
}

export const Modal: React.FC<ModalProps> = ({
  isOpen,
  onClose,
  title,
  description,
  children,
  footer,
  size = "md",
}) => {
  const titleId = React.useId();
  React.useEffect(() => {
    function handleEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        onClose();
      }
    }
    if (isOpen) {
      document.body.style.overflow = "hidden";
      document.addEventListener("keydown", handleEscape);
    }
    return () => {
      document.body.style.overflow = "unset";
      document.removeEventListener("keydown", handleEscape);
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      {/* Backdrop — flat dim, no blur */}
      <div
        className="fixed inset-0 bg-black/55"
        onClick={onClose}
      />

      {/* Modal Dialog — the one surface allowed the pop shadow */}
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        className={cn(
          "modal-panel relative z-50 flex flex-col w-full p-6 max-h-[90vh]",
          {
            "max-w-sm": size === "sm",
            "max-w-md": size === "md",
            "max-w-lg": size === "lg",
            "max-w-2xl": size === "xl",
          }
        )}
      >
        {/* Close Button — a full 40px target, not a bare 16px icon */}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={onClose}
          aria-label="Close"
          className="absolute right-4 top-4"
        >
          <X className="icon-sm" aria-hidden="true" />
        </Button>

        {/* Header */}
        {(title || description) && (
          <div className="mb-4 pr-6">
            {title && <h2 id={titleId} className="font-h3 font-semibold text-foreground">{title}</h2>}
            {description && <p className="text-xs text-muted mt-1">{description}</p>}
          </div>
        )}

        {/* Content — overflow-x-auto is the guard: a long unbroken
            payload scrolls inside the dialog instead of escaping it. */}
        <div className="flex-1 min-w-0 overflow-y-auto overflow-x-auto py-2 text-sm text-foreground/90">
          {children}
        </div>

        {/* Footer — flex-wrap so many/long buttons stack instead of
            squeezing out of the dialog at 390px. */}
        {footer && (
          <div className="mt-6 flex flex-wrap items-center justify-end gap-3 border-t border-border pt-4">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
};
