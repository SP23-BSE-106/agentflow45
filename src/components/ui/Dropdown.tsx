"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

interface DropdownContextProps {
  isOpen: boolean;
  setIsOpen: (isOpen: boolean) => void;
}

const DropdownContext = React.createContext<DropdownContextProps | null>(null);

export type DropdownProps = React.HTMLAttributes<HTMLDivElement>

export const Dropdown: React.FC<DropdownProps> = ({ children, className, ...props }) => {
  const [isOpen, setIsOpen] = React.useState(false);
  const containerRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    }
    // Escape closes the menu, like every other dismissable surface.
    function handleEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setIsOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleEscape);
    };
  }, []);

  return (
    <DropdownContext.Provider value={{ isOpen, setIsOpen }}>
      <div
        ref={containerRef}
        className={cn("relative inline-block text-left", className)}
        {...props}
      >
        {children}
      </div>
    </DropdownContext.Provider>
  );
};

export const DropdownTrigger: React.FC<{ children: React.ReactElement<{ onClick?: (e: React.MouseEvent) => void }> }> = ({ children }) => {
  const context = React.useContext(DropdownContext);
  if (!context) throw new Error("DropdownTrigger must be used inside Dropdown");

  return React.cloneElement(children, {
    onClick: (e: React.MouseEvent) => {
      children.props.onClick?.(e);
      context.setIsOpen(!context.isOpen);
    },
  });
};

export interface DropdownMenuProps extends React.HTMLAttributes<HTMLDivElement> {
  align?: "left" | "right";
}

/* KFS menu: surface panel, 4px radius, strong hairline, no shadow. */
export const DropdownMenu: React.FC<DropdownMenuProps> = ({
  className,
  align = "right",
  children,
  ...props
}) => {
  const context = React.useContext(DropdownContext);
  if (!context) throw new Error("DropdownMenu must be used inside Dropdown");

  if (!context.isOpen) return null;

  return (
    <div
      role="menu"
      className={cn(
        "absolute z-50 mt-2 w-56 rounded-sm border border-border-strong bg-surface p-1",
        align === "right" ? "right-0 origin-top-right" : "left-0 origin-top-left",
        className
      )}
      {...props}
    >
      {children}
    </div>
  );
};

export interface DropdownItemProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  icon?: React.ReactNode;
}

export const DropdownItem: React.FC<DropdownItemProps> = ({
  className,
  children,
  icon,
  onClick,
  ...props
}) => {
  const context = React.useContext(DropdownContext);
  if (!context) throw new Error("DropdownItem must be used inside Dropdown");

  return (
    <button
      type="button"
      role="menuitem"
      className={cn(
        "flex w-full items-center rounded-sm px-3 py-2 text-xs font-medium text-foreground/90 transition-colors hover:bg-[var(--row-hover)] hover:text-foreground focus:bg-[var(--row-hover)] focus:text-foreground",
        className
      )}
      onClick={(e) => {
        onClick?.(e);
        context.setIsOpen(false);
      }}
      {...props}
    >
      {icon && <span className="mr-2.5 icon-xs text-muted [&>svg]:h-full [&>svg]:w-full">{icon}</span>}
      {children}
    </button>
  );
};
