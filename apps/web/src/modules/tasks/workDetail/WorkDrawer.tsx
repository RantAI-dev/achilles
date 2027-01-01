import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';

export interface WorkDrawerProps {
  label: string;
  /** The project the work belongs to, shown before its key. */
  project?: { name: string; color: string };
  itemKey: string;
  onClose: () => void;
  footer?: React.ReactNode;
  hideHeader?: boolean;
  children: React.ReactNode;
}

/** The details panel over the right side of a work list. Its parent must be positioned. */
export const WorkDrawer: React.FC<WorkDrawerProps> = ({ label, project, itemKey, onClose, footer, hideHeader = false, children }) => {
  const asideRef = useRef<HTMLElement>(null);

  useEffect(() => {
    // When switching items from inside the drawer (e.g. parent/child links), the old button unmounts
    // and focus falls to body; keep keyboard focus in the new drawer without stealing it from a list.
    if (document.activeElement === document.body) {
      asideRef.current?.focus();
    }
  }, []);

  return (
    <aside
      ref={asideRef}
      tabIndex={-1}
      aria-label={label}
      className="flex min-h-0 w-full shrink-0 flex-col bg-background outline-none xl:absolute xl:inset-y-0 xl:right-0 xl:z-20 xl:w-[min(900px,calc(100%-180px))] xl:border-l xl:border-border xl:shadow-2xl"
    >
    {!hideHeader && (
    <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-5 md:px-6">
      <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-fg-3">
        {project && (
          <>
            <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: project.color }} aria-hidden="true" />
            <span className="min-w-0 truncate font-medium text-fg-2">{project.name}</span>
            <span aria-hidden="true">/</span>
          </>
        )}
        <span className="shrink-0 tabular-nums text-fg-2">{itemKey}</span>
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label="Close details"
        className="grid h-8 w-8 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 max-md:w-11"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
    )}
    <div className={`@container/detail min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-5 md:px-6 ${hideHeader ? 'pb-[max(calc(var(--composer-height,0px)+24px),calc(env(safe-area-inset-bottom)+24px))] scroll-pb-[max(calc(var(--composer-height,0px)+8px),calc(env(safe-area-inset-bottom)+8px))]' : 'pb-6'}`}>
      {children}
    </div>
    {footer}
  </aside>
  );
};
