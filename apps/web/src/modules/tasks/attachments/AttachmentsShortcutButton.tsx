import React from 'react';
import { Paperclip } from 'lucide-react';
import { cn } from '../../../lib/cn';

/**
 * Scrolls an Attachments section into view (respecting prefers-reduced-motion) and moves
 * keyboard focus to it without triggering a competing scroll.
 */
export function scrollAndFocusSection(section: HTMLElement | null) {
  if (!section) return;
  const reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (typeof section.scrollIntoView === 'function') {
    section.scrollIntoView({
      behavior: reducedMotion ? 'auto' : 'smooth',
      block: 'nearest',
    });
  }
  section.focus({ preventScroll: true });
}

export interface AttachmentsShortcutButtonProps {
  count: number;
  onClick: () => void;
  className?: string;
}

/** Small top-bar shortcut next to type & status badges that jumps to the Attachments section. */
export const AttachmentsShortcutButton: React.FC<AttachmentsShortcutButtonProps> = ({
  count,
  onClick,
  className,
}) => (
  <button
    type="button"
    onClick={onClick}
    className={cn(
      'inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-2 text-xs font-medium text-fg-2 transition-colors hover:bg-accent hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11',
      className,
    )}
  >
    <Paperclip className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
    <span>Attachments</span>
    {count > 0 && (
      <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-foreground">
        {count}
      </span>
    )}
  </button>
);
