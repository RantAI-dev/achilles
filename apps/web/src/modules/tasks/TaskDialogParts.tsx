import React from 'react';
import type { SelectOption } from '../../components/ui/select';
import { WORKSPACE_TODAY_ISO, addDaysIso } from '../../lib/taskDates';
import type { TaskIssueType, TaskPriority, TaskStatus } from '../../types/achilles';

export const STATUS_SELECT_OPTIONS: SelectOption<TaskStatus>[] = [
  { value: 'triage', label: 'In Triage' },
  { value: 'backlog', label: 'Backlog' },
  { value: 'todo', label: 'To Do' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'in_review', label: 'In Review' },
  { value: 'done', label: 'Done' },
  { value: 'declined', label: 'Declined' },
];

export const PRIORITY_SELECT_OPTIONS: SelectOption<TaskPriority>[] = [
  { value: 'urgent', label: 'Urgent' },
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
];

export const ISSUE_TYPE_SELECT_OPTIONS: SelectOption<TaskIssueType>[] = [
  { value: 'epic', label: 'Epic' },
  { value: 'story', label: 'Story' },
  { value: 'task', label: 'Task' },
  { value: 'bug', label: 'Bug' },
];

export const REPORT_TYPE_SELECT_OPTIONS: SelectOption<TaskIssueType>[] = [
  { value: 'bug', label: 'Bug' },
  { value: 'task', label: 'Task' },
  { value: 'story', label: 'Story' },
];

export const STORY_POINTS_OPTIONS: SelectOption[] = [
  { value: '__none__', label: 'Unestimated' },
  { value: '1', label: '1 pt' },
  { value: '2', label: '2 pts' },
  { value: '3', label: '3 pts' },
  { value: '5', label: '5 pts' },
  { value: '8', label: '8 pts' },
  { value: '13', label: '13 pts' },
];

export const QUICK_LABELS = ['frontend', 'design', 'release', 'mobile', 'ops'];

export const DueDatePresetPills: React.FC<{
  value: string;
  onChange: (nextIso: string) => void;
  sprintEndDate?: string;
}> = ({ value, onChange, sprintEndDate }) => {
  const todayIso = WORKSPACE_TODAY_ISO;
  const tomorrowIso = addDaysIso(WORKSPACE_TODAY_ISO, 1);
  const plus3Iso = addDaysIso(WORKSPACE_TODAY_ISO, 3);

  const presets: Array<{ label: string; iso: string; disabled?: boolean }> = [
    { label: 'Today', iso: todayIso },
    { label: 'Tomorrow', iso: tomorrowIso },
    { label: '+3d', iso: plus3Iso },
  ];
  if (sprintEndDate !== undefined) {
    presets.push({
      label: 'End of Sprint',
      iso: sprintEndDate || addDaysIso(WORKSPACE_TODAY_ISO, 13),
      disabled: !sprintEndDate,
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-1">
      {presets.map((p) => {
        const active = value === p.iso && !p.disabled;
        return (
          <button
            key={p.label}
            type="button"
            disabled={p.disabled}
            onClick={() => onChange(p.iso)}
            className={`rounded border px-1.5 py-0.5 text-[11px] font-medium transition-[background-color,border-color,color,transform] duration-150 cursor-pointer active:scale-[0.97] disabled:opacity-45 disabled:pointer-events-none ${
              active
                ? 'border-primary/40 bg-primary/10 text-primary'
                : 'border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted/70'
            }`}
          >
            {p.label}
          </button>
        );
      })}
      <button
        type="button"
        onClick={() => onChange('')}
        disabled={!value}
        className="rounded border border-border bg-background px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-[background-color,color,transform] duration-150 cursor-pointer active:scale-[0.97] disabled:opacity-40 disabled:pointer-events-none"
      >
        Clear
      </button>
    </div>
  );
};
