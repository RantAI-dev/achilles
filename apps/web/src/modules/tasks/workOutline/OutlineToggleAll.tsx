import React from 'react';
import { ChevronsUpDown } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import type { OutlineSource } from './tree';
import type { OutlineFold } from './useOutlineFold';

/** One switch for every branch. `compact` leaves the words out, for a toolbar that is already full. */
export const OutlineToggleAll: React.FC<{ fold: OutlineFold; items: readonly OutlineSource[]; compact?: boolean; className?: string }> = ({
  fold,
  items,
  compact = false,
  className,
}) => {
  if (!items.length) return null;
  const label = items.some((item) => !fold.isFolded(item)) ? 'Collapse all' : 'Expand all';
  return (
    <Button
      type="button"
      variant="ghost"
      size={compact ? 'iconSm' : 'sm'}
      onClick={() => fold.toggleAll(items)}
      aria-label={compact ? 'Expand or collapse all' : undefined}
      title={compact ? 'Expand or collapse all' : undefined}
      className={className}
    >
      <ChevronsUpDown className="h-3.5 w-3.5" aria-hidden="true" />
      {!compact && label}
    </Button>
  );
};
