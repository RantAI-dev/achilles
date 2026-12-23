import React from 'react';
import { Checkbox } from '../../../components/ui/checkbox';
import { cn } from '../../../lib/cn';
import { WorkTypeIcon } from '../registryWork/Visuals';

export interface TypeCheckProps {
  kind: string;
  itemKey: string;
  selected?: boolean;
  /** Something in the list is selected, so every row shows its checkbox. */
  selecting?: boolean;
  onToggle?: (checked: boolean) => void;
}

/**
 * The type icon, which gives its place to the row's checkbox on hover, on keyboard focus, on touch
 * screens and while a selection is open. The row carries `group/row`.
 */
export const TypeCheck: React.FC<TypeCheckProps> = ({ kind, itemKey, selected = false, selecting = false, onToggle }) => (
  <span className="relative grid h-4 w-4 shrink-0 place-items-center" title={kind}>
    <span
      className={cn(
        'grid place-items-center',
        onToggle && 'group-hover/row:opacity-0 group-has-[input:focus-visible,[role=checkbox]:focus-visible]/row:opacity-0 pointer-coarse:opacity-0',
        onToggle && selecting && 'opacity-0',
      )}
    >
      <WorkTypeIcon kind={kind} className="h-[15px] w-[15px]" />
    </span>
    {onToggle && (
      <span
        onClick={(event) => event.stopPropagation()}
        className={cn(
          'absolute inset-0 grid place-items-center opacity-0 focus-within:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100',
          selecting && 'opacity-100',
        )}
      >
        <Checkbox checked={selected} onCheckedChange={onToggle} aria-label={`Select ${itemKey}`} />
      </span>
    )}
  </span>
);
