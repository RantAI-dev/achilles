import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { Dialog, DialogContent, DialogTitle } from '../../../components/ui/dialog';
import { cn } from '../../../lib/cn';
import { useWorkPeek } from './workPeek';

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
  const { mode, back } = useWorkPeek();

  useEffect(() => {
    // A full page replaces the list, so the focus moves into it. Otherwise only when switching items
    // from inside the drawer left it on body, so it is never taken from a list.
    if (mode === 'page' || document.activeElement === document.body) {
      asideRef.current?.focus();
    }
    // Only when the drawer opens or changes mode.
  }, [mode]);

  const panel = (
    <aside
      ref={asideRef}
      tabIndex={-1}
      aria-label={label}
      className={cn(
        'relative flex min-h-0 w-full shrink-0 flex-col bg-background outline-none',
        !mode && 'xl:absolute xl:inset-y-0 xl:right-0 xl:z-20 xl:w-[min(900px,calc(100%-180px))] xl:border-l xl:border-border xl:shadow-2xl',
        // Beside the list, pushing it narrower; the line on its left closes it.
        mode === 'side' && 'xl:w-[min(720px,50%)] xl:border-l xl:border-border',
        mode === 'center' && 'h-full',
        mode === 'page' && 'flex-1'
      )}
    >
    {mode === 'center' && <DialogTitle className="sr-only">{label}</DialogTitle>}
    {mode === 'side' && (
      <button
        type="button"
        onClick={onClose}
        aria-label="Close details"
        className="absolute inset-y-0 -left-1 z-10 hidden w-2 cursor-pointer transition-colors duration-150 after:absolute after:inset-y-0 after:left-[3px] after:w-0.5 hover:after:bg-ring focus-visible:outline-none focus-visible:after:bg-ring xl:block"
      />
    )}
    {!hideHeader && (
    <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-5 md:px-6">
      <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-fg-3">
        {mode === 'page' && (
          <>
            <button type="button" onClick={onClose} className="shrink-0 rounded px-1 font-medium text-fg-2 transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
              {back}
            </button>
            <span aria-hidden="true">/</span>
          </>
        )}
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
        className={cn(
          'grid h-8 w-8 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 max-md:w-11',
          // One way out each: the dividing line beside a side peek, the breadcrumb on a page.
          mode === 'side' && 'xl:hidden',
          mode === 'page' && 'hidden'
        )}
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

  if (mode !== 'center') return panel;
  // The shared dialog keeps the focus inside and hides the page behind it.
  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        if (open) return;
        // Esc in a field or the text editor belongs to that field, not to the peek.
        const active = document.activeElement as HTMLElement | null;
        const typing = !!active && (active.isContentEditable || active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement);
        if (details.reason === 'escape-key' && typing) return;
        onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        initialFocus={asideRef}
        className="flex h-[88vh] w-[min(1000px,calc(100vw-48px))] max-w-none flex-col overflow-hidden rounded-xl p-0 shadow-2xl"
      >
        {panel}
      </DialogContent>
    </Dialog>
  );
};
