import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { ListFilter } from 'lucide-react';
import { Select, type SelectOption } from '../../components/ui/select';
import { Tooltip } from '../../components/ui/tooltip';
import { cn } from '../../lib/cn';
import type { TaskIssueType, TaskPriority, TaskSourceType } from '../../types/achilles';

const SOURCE_OPTIONS: { id: TaskSourceType | 'all'; label: string }[] = [
  { id: 'all', label: 'All sources' },
  { id: 'personal', label: 'Personal' },
  { id: 'chat', label: 'Chat' },
  { id: 'meetings', label: 'Meetings' },
  { id: 'docs', label: 'Docs' },
  { id: 'base', label: 'Base' },
  { id: 'mail', label: 'Mail' },
];

const TYPE_OPTIONS: { id: TaskIssueType | 'all'; label: string }[] = [
  { id: 'all', label: 'All types' },
  { id: 'epic', label: 'Epic' },
  { id: 'story', label: 'Story' },
  { id: 'task', label: 'Task' },
  { id: 'bug', label: 'Bug' },
];

const PRIORITY_OPTIONS: { id: TaskPriority | 'all'; label: string }[] = [
  { id: 'all', label: 'All priorities' },
  { id: 'urgent', label: 'Urgent' },
  { id: 'high', label: 'High' },
  { id: 'medium', label: 'Medium' },
  { id: 'low', label: 'Low' },
];

export interface TaskFilters {
  source: TaskSourceType | 'all';
  type: TaskIssueType | 'all';
  priority: TaskPriority | 'all';
  assignee: string;
}

export interface TaskFilterMenuProps {
  value: TaskFilters;
  onChange: (next: Partial<TaskFilters>) => void;
  assigneeOptions: SelectOption[];
}

function Chips<T extends string>({ label, options, value, onPick }: { label: string; options: { id: T; label: string }[]; value: T; onPick: (id: T) => void }) {
  return (
    <div>
      <p className="mb-1.5 text-xs text-muted-foreground">{label}</p>
      <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={label}>
        {options.map((opt) => (
          <button
            key={opt.id}
            type="button"
            role="radio"
            aria-checked={value === opt.id}
            onClick={() => onPick(opt.id)}
            className={cn(
              'h-7 rounded-md px-2.5 text-xs font-medium transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
              value === opt.id ? 'bg-brand-soft-2 text-foreground' : 'bg-muted/60 text-muted-foreground hover:text-foreground'
            )}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The Filter icon button of the Tasks header and its popover. The icon carries a count while filters are on. */
export const TaskFilterMenu: React.FC<TaskFilterMenuProps> = ({ value, onChange, assigneeOptions }) => {
  const count = [value.source, value.type, value.priority, value.assignee].filter((v) => v !== 'all').length;
  return (
    <Popover.Root>
      <Tooltip content="Filter" side="bottom">
        <Popover.Trigger
          aria-label={count ? `Filter, ${count} on` : 'Filter'}
          className={cn(
            'relative grid h-8 w-8 shrink-0 place-items-center rounded-md transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
            count ? 'cal-tone-blue bg-[var(--ce-bg)] text-[var(--ce-text)]' : 'text-muted-foreground hover:bg-hover hover:text-foreground'
          )}
        >
          <ListFilter className="h-4 w-4" />
          {count > 0 && (
            <span className="absolute -right-1 -top-1 grid h-4 min-w-4 place-items-center rounded-full bg-[var(--ce-bar)] px-1 text-[10px] font-semibold tabular-nums text-white">
              {count}
            </span>
          )}
        </Popover.Trigger>
      </Tooltip>
      <Popover.Portal>
        <Popover.Positioner sideOffset={6} align="end" className="z-50">
          <Popover.Popup className="w-80 origin-[var(--transform-origin)] space-y-3.5 rounded-lg border border-border bg-popover p-4 text-popover-foreground shadow-lg outline-none transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[ending-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[starting-style]:opacity-0">
            <div className="flex h-5 items-center justify-between">
              <span className="text-sm font-semibold text-foreground">Filter</span>
              {count > 0 && (
                <button
                  type="button"
                  onClick={() => onChange({ source: 'all', type: 'all', priority: 'all', assignee: 'all' })}
                  className="text-xs text-fg-2 hover:text-foreground hover:underline cursor-pointer"
                >
                  Reset all
                </button>
              )}
            </div>
            <Chips label="Type" options={TYPE_OPTIONS} value={value.type} onPick={(type) => onChange({ type })} />
            <Chips label="Priority" options={PRIORITY_OPTIONS} value={value.priority} onPick={(priority) => onChange({ priority })} />
            <div>
              <p className="mb-1.5 text-xs text-muted-foreground">Assignee</p>
              <Select
                size="sm"
                value={value.assignee}
                onValueChange={(assignee) => onChange({ assignee })}
                options={[{ value: 'all', label: 'All assignees' }, ...assigneeOptions]}
                aria-label="Filter by assignee"
                className="w-full"
              />
            </div>
            <Chips label="Source" options={SOURCE_OPTIONS} value={value.source} onPick={(source) => onChange({ source })} />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
};
