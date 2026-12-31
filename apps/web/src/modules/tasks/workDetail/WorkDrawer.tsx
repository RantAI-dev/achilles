import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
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
    if (mode !== 'center') return;
    asideRef.current?.focus();
    // The inspector leaves Esc alone while a dialog is open, and this panel is that dialog.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement) return;
      if (document.querySelector('[aria-haspopup][aria-expanded="true"]') || document.querySelectorAll('[role="dialog"]').length > 1) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode, onClose]);

  useEffect(() => {
    // When switching items from inside the drawer (e.g. parent/child links), the old button unmounts
    // and focus falls to body; keep keyboard focus in the new drawer without stealing it from a list.
    if (document.activeElement === document.body) {
      asideRef.current?.focus();
    }
  }, []);

  const panel = (
    <aside
      ref={asideRef}
      tabIndex={-1}
      aria-label={label}
      role={mode === 'center' ? 'dialog' : undefined}
      aria-modal={mode === 'center' ? true : undefined}
      className={cn(
        'relative flex min-h-0 w-full shrink-0 flex-col bg-background outline-none',
        !mode && 'xl:absolute xl:inset-y-0 xl:right-0 xl:z-20 xl:w-[min(900px,calc(100%-180px))] xl:border-l xl:border-border xl:shadow-2xl',
        // Beside the list, pushing it narrower; the line on its left closes it.
        mode === 'side' && 'xl:w-[min(720px,50%)] xl:border-l xl:border-border',
        mode === 'center' &&
          'fixed inset-x-0 top-[6vh] z-50 mx-auto h-[88vh] w-[min(1000px,calc(100vw-48px))] rounded-xl border border-border shadow-2xl animate-in fade-in zoom-in-95 duration-200 motion-reduce:animate-none',
        mode === 'page' && 'flex-1'
      )}
    >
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
  return (
    <>
      <div aria-hidden="true" onClick={onClose} className="fixed inset-0 z-40 bg-black/25 animate-in fade-in duration-200 motion-reduce:animate-none" />
      {panel}
    </>
  );
};
