// The rows of the `/` menu. The focus stays where the person types.
import React from 'react';
import { cn } from '../../../../lib/cn';
import { optionId, useShowOption } from '../suggest/listHooks';
import { GROUPS, type MenuItem } from './slashItems';

interface SlashListProps {
  id: string;
  items: readonly MenuItem[];
  /** While a word filters the list, its order is the answer and no group is named. */
  grouped: boolean;
  marked: number;
  onMark: (index: number) => void;
  onTake: (index: number) => void;
  style: React.CSSProperties;
  ref: React.Ref<HTMLDivElement>;
}

export const SlashList: React.FC<SlashListProps> = ({ id, items, grouped, marked, onMark, onTake, style, ref }) => {
  useShowOption(id, marked, style.top !== undefined);
  const option = (item: MenuItem, index: number) => (
    <div
      key={item.id}
      id={optionId(id, index)}
      role="option"
      aria-selected={index === marked}
      onMouseEnter={() => onMark(index)}
      onClick={() => onTake(index)}
      className={cn(
        'flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm max-md:py-2.5',
        index === marked && 'bg-accent text-accent-foreground',
      )}
    >
      <item.icon aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
      <span className="truncate">{item.label}</span>
    </div>
  );
  return (
    <div
      ref={ref}
      style={style}
      // A press, also one on the scroll bar or a group's name, must not take the focus from the text.
      onMouseDown={(event) => event.preventDefault()}
      className="absolute z-30 w-64 max-w-[calc(100%-1rem)] overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
    >
      <div id={id} role="listbox" aria-label="Commands">
        {grouped
          ? GROUPS.map((group) => {
              const own = items.filter((item) => item.group === group.id);
              if (own.length === 0) return null;
              const heading = `${id}-${group.id}`;
              return (
                <div key={group.id} role="group" aria-labelledby={heading}>
                  <div id={heading} role="presentation" className="px-2 pt-1.5 pb-0.5 text-xs text-muted-foreground">
                    {group.label}
                  </div>
                  {own.map((item) => option(item, items.indexOf(item)))}
                </div>
              );
            })
          : items.map(option)}
      </div>
    </div>
  );
};
