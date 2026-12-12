"use client";

import * as React from "react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/Button";

export interface ErrorStateProps {
  /** Short heading, in plain words. */
  title: string;
  /** One plain-words sentence: what failed and why. */
  message: string;
  /** What the user can do next, in plain words. */
  whatToDo?: string;
  /** When given, a "Try again" button calls this (error boundary reset). */
  onRetry?: () => void;
  retryLabel?: string;
  /** Where the way-back button goes. Defaults to the dashboard. */
  backHref?: string;
  backLabel?: string;
  /**
   * Render the way-back link as a plain <a> instead of next/link.
   * Needed in global-error.tsx, where the root layout has failed and
   * there is no router context for Link.
   */
  plainLinks?: boolean;
  className?: string;
}

/**
 * One shared error panel for every error surface (error.tsx,
 * global-error.tsx, not-found.tsx, and the canvas run panel): a panel
 * with a danger mark, plain words, and a way back. Never shows a
 * stack trace or a raw error code — the raw error stays in the console
 * for debugging.
 */
export const ErrorState: React.FC<ErrorStateProps> = ({
  title,
  message,
  whatToDo,
  onRetry,
  retryLabel = "Try again",
  backHref = "/dashboard",
  backLabel = "Go to the dashboard",
  plainLinks = false,
  className,
}) => {
  return (
    <div
      role="alert"
      className={cn(
        "modal-panel mx-auto w-full max-w-[640px] p-8 text-center sm:p-10",
        className
      )}
    >
      <div
        aria-hidden="true"
        className="mx-auto mb-5 flex h-12 w-12 items-center justify-center rounded-full border border-[var(--danger)] text-[var(--danger)]"
      >
        <svg
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="8" x2="12" y2="12" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </svg>
      </div>
      <h1 className="mb-3 text-2xl font-semibold tracking-[-0.015em] text-[var(--text)] sm:text-3xl">
        {title}
      </h1>
      <p className="mb-3 text-sm leading-relaxed text-[var(--muted)]">{message}</p>
      {whatToDo ? (
        <p className="mb-8 text-sm leading-relaxed text-[var(--muted)]">{whatToDo}</p>
      ) : null}
      <div className="flex flex-col items-center justify-center gap-3 sm:flex-row">
        {onRetry ? (
          <Button type="button" onClick={onRetry}>
            {retryLabel}
          </Button>
        ) : null}
        {plainLinks ? (
          <a href={backHref} className="btn btn-secondary">
            {backLabel}
          </a>
        ) : (
          <Link href={backHref} className="btn btn-secondary">
            {backLabel}
          </Link>
        )}
      </div>
    </div>
  );
};
ErrorState.displayName = "ErrorState";
