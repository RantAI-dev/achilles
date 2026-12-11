import React from 'react';
import { cn } from '../../lib/cn';

/** A muted "Cancelled" label on a struck-through event chip or row. */
export const CancelledEventBadge: React.FC<{ className?: string }> = ({ className }) => (
  <span
    className={cn(
      'inline-flex shrink-0 items-center rounded border border-border bg-muted px-1 py-px text-[10px] font-medium leading-tight text-muted-foreground',
      className
    )}
  >
    Cancelled
  </span>
);
