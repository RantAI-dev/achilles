import React from 'react';
import { Paperclip } from 'lucide-react';
import { cn } from '../../../lib/cn';

const SCROLL_GAP = 16;

function scrollParent(element: HTMLElement): HTMLElement | null {
  let parent = element.parentElement;
  while (parent) {
    const { overflowY } = window.getComputedStyle(parent);
    if (overflowY === 'auto' || overflowY === 'scroll') return parent;
    parent = parent.parentElement;
  }
  return null;
}

/**
 * Brings the Attachments section to the top of its panel (respecting prefers-reduced-motion) and
 * moves keyboard focus to it. Only the panel scrolls: scrollIntoView would also shift the clipped
 * page frames around it and push the panel's header out of sight.
 */
export function scrollAndFocusSection(section: HTMLElement | null) {
  if (!section) return;
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  const panel = scrollParent(section);
  panel?.scrollTo?.({
    top:
      panel.scrollTop +
      section.getBoundingClientRect().top -
      panel.getBoundingClientRect().top -
      SCROLL_GAP,
    behavior: reducedMotion ? 'auto' : 'smooth',
  });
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
      'inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-2 text-xs font-medium text-fg-2 transition-colors hover:bg-accent hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 max-md:min-w-11 max-md:justify-center',
      className,
    )}
  >
    <Paperclip className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
    <span className="max-md:sr-only">Attachments</span>
    {count > 0 && (
      <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-foreground">
        {count}
      </span>
    )}
  </button>
);
