import React from 'react';
import { Ban } from 'lucide-react';
import { cn } from '../../lib/cn';

/**
 * A compact cancelled marker for a struck-through event chip or row. Icon-only, so a
 * long title truncates around it instead of pushing it (or the title) off the chip;
 * the word stays available to assistive tech and as a hover title.
 */
export const CancelledEventBadge: React.FC<{ className?: string }> = ({ className }) => (
  <span
    title="Cancelled"
    className={cn(
      // Below a 5rem chip the border and padding drop away (month chips are the
      // container) so the icon alone leaves room for a truncated title.
      'inline-flex shrink-0 items-center rounded border border-border bg-muted px-1 py-px text-muted-foreground @max-[5rem]:border-transparent @max-[5rem]:bg-transparent @max-[5rem]:px-0',
      className
    )}
  >
    <Ban aria-hidden="true" className="h-3 w-3" />
    <span className="sr-only">Cancelled</span>
  </span>
);
