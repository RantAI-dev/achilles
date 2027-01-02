import React, { useState } from 'react';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../components/ui/popover';
import { cn } from '../../lib/cn';
import { formatShortDate } from '../../lib/schedule';
import type { TaskItem } from '../../types/achilles';
import { workTone } from './TaskTimeline';

/** Chips a month cell shows before the rest goes behind "+N more"; three fit the smallest cell. */
export const CHIPS_PER_DAY = 3;

const WorkChip: React.FC<{ task: TaskItem; selected: boolean; onOpen: (id: string) => void }> = ({ task, selected, onOpen }) => {
  const done = task.completed || task.status === 'done';
  return (
    <button
      type="button"
      onClick={() => onOpen(task.id)}
      className={cn(
        workTone(task),
        'flex h-6 w-full min-w-0 shrink-0 items-center gap-1.5 rounded-[5px] bg-[var(--ce-bg)] pl-1 pr-1.5 text-left text-xs font-medium text-[var(--ce-text)] transition-colors duration-150 hover:bg-[var(--ce-bg-hover)] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
        selected && 'ring-2 ring-[var(--ce-bar)]'
      )}
    >
      <span className="h-3.5 w-[3px] shrink-0 rounded-full bg-[var(--ce-bar)]" aria-hidden="true" />
      <span className={cn('truncate', done && 'line-through opacity-70')}>{task.title}</span>
    </button>
  );
};

/** One day's work in a month cell: what fits, then "+N more" that lists the whole day. */
export const WorkDayChips: React.FC<{ iso: string; items: TaskItem[]; selectedId: string | null; onOpen: (id: string) => void }> = ({
  iso,
  items,
  selectedId,
  onOpen,
}) => {
  const [open, setOpen] = useState(false);
  const shown = items.length > CHIPS_PER_DAY ? items.slice(0, CHIPS_PER_DAY - 1) : items;
  // Picking from the list opens the item, so the list closes instead of covering it.
  const openFromList = (id: string) => {
    setOpen(false);
    onOpen(id);
  };
  const hidden = items.length - shown.length;
  return (
    <>
      {shown.map((task) => (
        <WorkChip key={task.id} task={task} selected={selectedId === task.id} onOpen={onOpen} />
      ))}
      {hidden > 0 && (
        <PopoverRoot open={open} onOpenChange={setOpen}>
          <PopoverTrigger className="h-6 w-full shrink-0 truncate whitespace-nowrap rounded-[5px] px-1 text-left text-xs font-medium tabular-nums text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
            +{hidden} more
          </PopoverTrigger>
          <PopoverContent side="bottom" align="start" sideOffset={4} aria-label={`Work due ${formatShortDate(iso)}`} className="w-[min(18rem,calc(100vw-1rem))]">
            <div className="flex items-baseline gap-2 px-1 pb-1.5">
              <span className="text-[13px] font-semibold text-foreground">{formatShortDate(iso)}</span>
              <span className="text-xs tabular-nums text-muted-foreground">{items.length} due</span>
            </div>
            <div className="flex max-h-72 flex-col gap-0.5 overflow-y-auto">
              {items.map((task) => (
                <WorkChip key={task.id} task={task} selected={selectedId === task.id} onOpen={openFromList} />
              ))}
            </div>
          </PopoverContent>
        </PopoverRoot>
      )}
    </>
  );
};
