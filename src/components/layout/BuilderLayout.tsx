"use client";

import * as React from "react";
import Link from "next/link";
import { motion } from "framer-motion";
import { ArrowLeft, Play, Save, CloudLightning, Terminal, ChevronDown, ChevronUp, ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { ThemeToggle } from "@/components/ui/ThemeToggle";
import { cn } from "@/lib/utils";
import { houseSpringTransition } from "@/lib/motion/spring";

interface BuilderLayoutProps {
  children: React.ReactNode; // Typically the react-flow canvas
  title: string;
  subtitle?: string;
  leftPanel?: React.ReactNode;
  rightPanel?: React.ReactNode;
  bottomLogs?: React.ReactNode;
  onRun?: () => void;
  onSave?: () => void;
  onDeploy?: () => void;
  /**
   * Label for the save button. It reads "Save" in the builder; the
   * testing sandbox has no draft to save, so it passes its own wording rather
   * than shipping a button whose label promises something it does not do.
   */
  saveLabel?: string;
  /** Label for the run button. The builder runs the flow; the sandbox runs
   *  the last message again, so it passes its own wording. */
  runLabel?: string;
  /** Where "Try it out" goes — the builder carries the agent so the sandbox opens with it. */
  sandboxHref?: string;
  isRunning?: boolean;
  isSaving?: boolean;
  autoSaveStatus?: "idle" | "saving" | "saved" | "error";
  /** True when the last save went to this browser, not the server — a guest's
   *  auto-save. The indicator then says so in plain words. */
  savedInBrowser?: boolean;
  /** Server's reason for the last failed save, shown verbatim when it fails. */
  autoSaveError?: string | null;
  lastSavedTime?: Date | null;
  /** Latest step-by-step line, shown in the collapsed log bar as the
   *  one status line (audit m7: the record reads as status, not logs). */
  lastLogLine?: string | null;
}

export const BuilderLayout: React.FC<BuilderLayoutProps> = ({
  children,
  title,
  subtitle,
  leftPanel,
  rightPanel,
  bottomLogs,
  onRun,
  onSave,
  onDeploy,
  saveLabel = "Save",
  runLabel = "Run",
  sandboxHref = "/testing-sandbox",
  isRunning = false,
  isSaving = false,
  autoSaveStatus = "idle",
  savedInBrowser = false,
  autoSaveError = null,
  lastSavedTime = null,
  lastLogLine = null,
}) => {
  // On a phone the log pane starts collapsed to one status line (audit
  // m7) and the panels start closed so the canvas is visible; on a
  // desktop they start open as before.
  const [showLogs, setShowLogs] = React.useState(() => typeof window === "undefined" || window.innerWidth >= 768);
  const [leftOpen, setLeftOpen] = React.useState(() => typeof window === "undefined" || window.innerWidth >= 768);
  const [rightOpen, setRightOpen] = React.useState(() => typeof window === "undefined" || window.innerWidth >= 768);
  // First-use label for the step palette (audit M6): the closed tab
  // reads "Steps" until the user has opened the palette once, then it
  // is just the chevron. Remembered in this browser so it never nags.
  const [stepsHintSeen, setStepsHintSeen] = React.useState(
    () => typeof window === "undefined" || window.localStorage.getItem("builder-steps-hint-seen") === "1",
  );
  const openLeftPanel = () => {
    setLeftOpen(true);
    if (!stepsHintSeen) {
      setStepsHintSeen(true);
      try {
        window.localStorage.setItem("builder-steps-hint-seen", "1");
      } catch {
        // The hint is a nicety; a blocked store must not break the panel.
      }
    }
  };

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-background text-foreground select-none">
      {/* Header bar */}
      <header className="min-h-14 border-b border-border bg-background px-4 py-2 flex flex-wrap items-center justify-between gap-2 flex-shrink-0 z-10">
        <div className="flex items-center gap-3 min-w-0">
          <Link href="/dashboard">
            <Button type="button" variant="ghost" size="icon" aria-label="Back to dashboard">
              <ArrowLeft className="icon-sm" />
            </Button>
          </Link>
          <div className="flex flex-col text-left">
            <h1 className="text-xs font-bold text-foreground leading-none">{title}</h1>
            {subtitle && <p className="text-[10px] text-muted mt-1">{subtitle}</p>}
          </div>
        </div>

        {/* Builder Toolbar Actions */}
        <div className="flex flex-wrap items-center gap-2">
          {onRun && (
            <Button
              variant="outline"
              size="sm"
              onClick={onRun}
              isLoading={isRunning}
              className="border-accent/20 text-accent hover:bg-accent/10"
            >
              <Play className="icon-xs mr-1.5 fill-current" />
              {runLabel}
            </Button>
          )}
          <Link href={sandboxHref}>
            <Button variant="outline" size="sm" className="text-foreground">
              <Terminal className="icon-xs mr-1.5 text-accent" />
              Try it out
            </Button>
          </Link>
          {onSave && (
            <Button
              variant="secondary"
              size="sm"
              onClick={onSave}
              isLoading={isSaving}
              disabled={isSaving}
            >
              <Save className="icon-xs mr-1.5" />
              {saveLabel}
            </Button>
          )}
          
          {/* Auto-save Status Indicator */}
          {autoSaveStatus !== "idle" && (
            <div
              className="status-line"
              title={autoSaveError ?? undefined}
            >
              {autoSaveStatus === "saving" && (
                <>
                  <span className="lamp lamp-dev" />
                  Saving...
                </>
              )}
              {autoSaveStatus === "saved" && (
                <>
                  <span className="lamp lamp-ok" />
                  {savedInBrowser ? "Saved in this browser" : "Saved"}
                </>
              )}
              {autoSaveStatus === "error" && (
                <>
                  <span className="lamp lamp-danger" />
                  Save Failed
                </>
              )}
            </div>
          )}
          
          {lastSavedTime && (
            <span className="text-[9px] text-muted ml-1">
              Last saved: {lastSavedTime.toLocaleTimeString()}
            </span>
          )}
          {onDeploy && (
            <Button size="sm" onClick={onDeploy}>
              <CloudLightning className="icon-xs mr-1.5" />
              Make live
            </Button>
          )}
          <ThemeToggle />
        </div>
      </header>

      {/* A failed auto-save must say why — "Save Failed" alone sends you to the
          console with no endpoint, no status text and no server message. */}
      {autoSaveStatus === "error" && autoSaveError && (
        <div
          role="alert"
          className="notice-danger flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-4 py-2 text-[11px]"
        >
          <span className="font-semibold shrink-0">Save failed — your last change was not written.</span>
          <span className="truncate" title={autoSaveError}>
            {autoSaveError}
          </span>
        </div>
      )}

      {/* Main Body Panels */}
      <div className="flex-1 flex min-h-0 relative">
        {/* Left Side Panel */}
        {leftPanel && leftOpen && (
          <aside className="w-72 border-r border-border bg-surface flex flex-col min-w-[280px] z-30 max-md:fixed max-md:left-0 max-md:top-14 max-md:bottom-0 max-md:border-r-2 max-md:border-border-strong">
            {leftPanel}
          </aside>
        )}
        
        {/* Toggle Left Button — a 44px hit area (audit M6/M1), with a
            "Steps" label until the palette has been opened once. The
            glyph stays 20px; the padding is the target. */}
        {leftPanel && (
          <Button
            type="button"
            variant="secondary"
            size="icon"
            aria-label={leftOpen ? "Close step list" : "Open step list"}
            onClick={() => (leftOpen ? setLeftOpen(false) : openLeftPanel())}
            className={cn(
              "absolute top-1/2 -translate-y-1/2 z-20 h-11 rounded-r-sm border-l-0",
              leftOpen ? "left-72 w-11" : "left-0 min-w-11 px-3",
            )}
          >
            {leftOpen ? <ChevronLeft className="icon-xs" /> : <ChevronRight className="icon-xs" />}
            {!leftOpen && !stepsHintSeen && (
              <span className="text-[11px] font-semibold text-muted">Steps</span>
            )}
          </Button>
        )}

        {/* Center Workspace Area */}
        <div className="flex-1 flex flex-col min-w-0 relative">
          <div className="flex-1 relative bg-background">
            {children}
          </div>

          {/* Bottom Log Pane — the height rides the house spring
              (audit m4: a layout property animated by a fixed CSS
              transition jumps on a mid-animation re-tap; a spring
              re-targets from the live value). The record itself is a
              status line in the sans face (audit m7); only run traces
              keep mono, which the page's renderer decides per line. */}
          {bottomLogs && (
            <motion.div
              className="border-t border-border bg-surface flex flex-col z-10 overflow-hidden"
              initial={false}
              animate={{ height: showLogs ? 256 : 36 }}
              transition={houseSpringTransition}
            >
              <div
                onClick={() => setShowLogs(!showLogs)}
                className="h-9 px-4 flex items-center justify-between gap-2 border-b border-border hover:bg-[var(--row-hover)] cursor-pointer text-xs font-semibold text-muted hover:text-foreground select-none shrink-0"
              >
                <div className="flex items-center gap-2 shrink-0">
                  <Terminal className="icon-sm text-accent" />
                  <span>Step-by-step record</span>
                </div>
                {!showLogs && lastLogLine && (
                  <span className="min-w-0 flex-1 truncate text-[11px] font-normal text-muted">
                    {lastLogLine}
                  </span>
                )}
                <div className="shrink-0">{showLogs ? <ChevronDown className="icon-sm" /> : <ChevronUp className="icon-sm" />}</div>
              </div>
              {showLogs && <div className="flex-1 overflow-auto bg-[var(--surface-2)] text-xs select-text">{bottomLogs}</div>}
            </motion.div>
          )}
        </div>

        {/* Toggle Right Button — a 44px hit area (audit M1); the
            glyph stays 20px and the padding is the target. */}
        {rightPanel && (
          <Button
            type="button"
            variant="secondary"
            size="icon"
            aria-label={rightOpen ? "Close settings panel" : "Open settings panel"}
            onClick={() => setRightOpen(!rightOpen)}
            className={cn(
              "absolute top-1/2 -translate-y-1/2 z-20 h-11 w-11 rounded-l-sm border-r-0",
              rightOpen ? "right-[320px]" : "right-0"
            )}
          >
            {rightOpen ? <ChevronRight className="icon-xs" /> : <ChevronLeft className="icon-xs" />}
          </Button>
        )}

        {/* Right Properties Panel */}
        {rightPanel && rightOpen && (
          <aside className="w-80 border-l border-border bg-surface flex flex-col min-w-[300px] z-30 max-md:fixed max-md:right-0 max-md:top-14 max-md:bottom-0 max-md:border-l-2 max-md:border-border-strong">
            {rightPanel}
          </aside>
        )}
      </div>
    </div>
  );
};
