import React, { useEffect, useState } from 'react';
import { AlertCircle, Calendar } from 'lucide-react';
import type { CalendarHolidayMarker } from '../../components/ui/calendar';
import { DatePicker } from '../../components/ui/date-picker';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { Select, type SelectOption } from '../../components/ui/select';
import type { TaskIssueType, TaskItem, TaskPriority, TaskSprint, TaskStatus } from '../../types/achilles';
import {
  DueDatePresetPills,
  ISSUE_TYPE_SELECT_OPTIONS,
  PRIORITY_SELECT_OPTIONS,
  QUICK_LABELS,
  STATUS_SELECT_OPTIONS,
  STORY_POINTS_OPTIONS,
} from './TaskDialogParts';


export interface IssueDraft {
  projectId: string;
  teamId: string;
  type: TaskIssueType;
  title: string;
  notes: string;
  status: TaskStatus;
  priority: TaskPriority;
  assigneeId: string;
  sprintId: string;
  epicId: string;
  points: string;
  startDate: string;
  dueDate: string;
  labels: string[];
}

export interface CreatedIssueInput {
  title: string;
  issueType: TaskIssueType;
  notes?: string;
  status: TaskStatus;
  priority: TaskPriority;
  assigneeId: string | null;
  projectId?: string;
  sprintId?: string;
  epicId?: string;
  storyPoints?: number;
  labels: string[];
  startDate: string;
  dueDate: string;
  teamId: string | null;
}

export interface CreateIssueDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaults: IssueDraft;
  projectOptions: SelectOption[];
  assigneeOptions: SelectOption[];
  teamOptions: SelectOption[];
  showTeam: boolean;
  sprints: TaskSprint[];
  tasks: TaskItem[];
  weekStartsOn?: 0 | 1;
  workingDays?: readonly number[];
  holidayByDate?: ReadonlyMap<string, CalendarHolidayMarker>;
  onSubmit: (input: CreatedIssueInput) => void;
}

export const CreateIssueDialog: React.FC<CreateIssueDialogProps> = ({
  open,
  onOpenChange,
  defaults,
  projectOptions,
  assigneeOptions,
  teamOptions,
  showTeam,
  sprints,
  tasks,
  weekStartsOn,
  workingDays,
  holidayByDate,
  onSubmit,
}) => {
  const [draft, setDraft] = useState<IssueDraft>(defaults);
  useEffect(() => {
    if (open) setDraft(defaults);
  }, [open, defaults]);
  const patch = (change: Partial<IssueDraft>) => setDraft((prev) => ({ ...prev, ...change }));

  const getSprintSelectOptions = (projectId: string): SelectOption[] => [
    { value: '__backlog__', label: 'Backlog' },
    ...sprints
      .filter((s) => s.projectId === projectId && s.status !== 'completed')
      .map((s) => ({ value: s.id, label: s.status === 'active' ? `${s.name} (Active)` : s.name })),
  ];

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const title = draft.title.trim();
    if (!title) return;
    if (draft.startDate && draft.dueDate && draft.dueDate < draft.startDate) return;
    const pointsNum = draft.points === '__none__' ? undefined : Number.parseInt(draft.points, 10);
    onSubmit({
      title,
      issueType: draft.type,
      notes: draft.notes.trim() || undefined,
      status: draft.type === 'epic' ? (draft.status === 'backlog' ? 'todo' : draft.status) : draft.status,
      priority: draft.priority,
      assigneeId: draft.assigneeId === '__unassigned__' ? null : draft.assigneeId,
      projectId: draft.projectId === '__none__' ? undefined : draft.projectId,
      sprintId: draft.type === 'epic' || draft.sprintId === '__backlog__' ? undefined : draft.sprintId,
      epicId: draft.type === 'epic' || draft.epicId === '__none__' ? undefined : draft.epicId,
      storyPoints: Number.isNaN(pointsNum ?? NaN) ? undefined : pointsNum,
      labels: draft.labels,
      startDate: draft.startDate,
      dueDate: draft.dueDate,
      teamId: draft.teamId === '__none__' ? null : draft.teamId,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="New Issue"
        description="Add an Epic, Story, Task, or Bug to your project sprint or personal backlog."
        className="max-w-xl p-0 overflow-hidden max-h-[82vh] flex flex-col"
      >
        <form onSubmit={submit} className="flex flex-col min-h-0 flex-1 overflow-hidden">
          <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Project</span>
                <Select
                  value={draft.projectId}
                  onValueChange={(next) => {
                    const nextActiveSprint = sprints.find((s) => s.projectId === next && s.status === 'active');
                    patch({
                      projectId: next,
                      sprintId: nextActiveSprint?.id ?? '__backlog__',
                      epicId: '__none__',
                    });
                  }}
                  options={projectOptions}
                  aria-label="Issue project"
                  className="w-full"
                />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Issue Type</span>
                <Select value={draft.type} onValueChange={(type) => patch({ type })} options={ISSUE_TYPE_SELECT_OPTIONS} aria-label="Issue type" className="w-full" />
              </div>
            </div>

            <label className="space-y-1.5 block">
              <span className="text-xs font-medium text-muted-foreground block">Title</span>
              <input
                type="text"
                autoFocus
                required
                value={draft.title}
                onChange={(e) => patch({ title: e.target.value })}
                placeholder="e.g. Polish pricing table mobile breakpoints"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
              />
            </label>

            <label className="space-y-1.5 block">
              <span className="text-xs font-medium text-muted-foreground block">Description</span>
              <textarea
                rows={3}
                value={draft.notes}
                onChange={(e) => patch({ notes: e.target.value })}
                placeholder="Context, acceptance criteria, or related links..."
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary resize-none"
              />
            </label>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Status</span>
                <Select value={draft.status} onValueChange={(status) => patch({ status })} options={STATUS_SELECT_OPTIONS} aria-label="Issue status" className="w-full" />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Priority</span>
                <Select value={draft.priority} onValueChange={(priority) => patch({ priority })} options={PRIORITY_SELECT_OPTIONS} aria-label="Issue priority" className="w-full" />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Story Points</span>
                <Select value={draft.points} onValueChange={(points) => patch({ points })} options={STORY_POINTS_OPTIONS} aria-label="Story points" className="w-full" />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Assignee</span>
                <Select
                  value={draft.assigneeId || '__unassigned__'}
                  onValueChange={(assigneeId) => patch({ assigneeId })}
                  options={
                    assigneeOptions.some((o) => o.value === '__unassigned__')
                      ? assigneeOptions
                      : [{ value: '__unassigned__', label: 'Unassigned' }, ...assigneeOptions]
                  }
                  aria-label="Assignee"
                  className="w-full"
                />
              </div>

              {showTeam && (
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-muted-foreground block">Team</span>
                  <Select
                    value={draft.teamId}
                    onValueChange={(teamId) => patch({ teamId })}
                    options={[{ value: '__none__', label: 'No team' }, ...teamOptions]}
                    aria-label="Team"
                    className="w-full"
                  />
                </div>
              )}

              {draft.projectId !== '__none__' && draft.type !== 'epic' && (
                <>
                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-muted-foreground block">Sprint</span>
                    <Select
                      value={draft.sprintId}
                      onValueChange={(sprintId) => patch({ sprintId })}
                      options={getSprintSelectOptions(draft.projectId)}
                      aria-label="Sprint"
                      className="w-full"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-muted-foreground block">Parent Epic</span>
                    <Select
                      value={draft.epicId}
                      onValueChange={(epicId) => patch({ epicId })}
                      options={[
                        { value: '__none__', label: 'None' },
                        ...tasks
                          .filter((t) => t.projectId === draft.projectId && t.issueType === 'epic')
                          .map((ep) => ({ value: ep.id, label: `${ep.key ?? ''} ${ep.title}`.trim() })),
                      ]}
                      aria-label="Parent epic"
                      className="w-full"
                    />
                  </div>
                </>
              )}
            </div>

            <div className="space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground block">Labels</span>
              <div className="flex flex-wrap gap-1.5">
                {QUICK_LABELS.map((lbl) => {
                  const active = draft.labels.includes(lbl);
                  return (
                    <button
                      key={lbl}
                      type="button"
                      onClick={() =>
                        patch({ labels: active ? draft.labels.filter((l) => l !== lbl) : [...draft.labels, lbl] })
                      }
                      className={`rounded-md border px-2 py-1 text-xs font-medium transition-[background-color,border-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer ${
                        active
                          ? 'border-primary/40 bg-primary/10 text-primary'
                          : 'border-border bg-muted/40 text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {lbl}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-2">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5 block">
                  <span className="text-xs font-medium text-muted-foreground inline-flex items-center gap-1">
                    <Calendar className="h-3.5 w-3.5" /> Start Date
                  </span>
                  <DatePicker
                    className="w-full"
                    value={draft.startDate}
                    onValueChange={(startDate) => patch({ startDate })}
                    clearable
                    weekStartsOn={weekStartsOn}
                    workingDays={workingDays}
                    holidayByDate={holidayByDate}
                    aria-label="Start date"
                  />
                </div>

                <div className="space-y-1.5 block">
                  <span className="text-xs font-medium text-muted-foreground inline-flex items-center gap-1">
                    <Calendar className="h-3.5 w-3.5" /> Due Date
                  </span>
                  <DatePicker
                    className="w-full"
                    value={draft.dueDate}
                    onValueChange={(dueDate) => patch({ dueDate })}
                    clearable
                    weekStartsOn={weekStartsOn}
                    workingDays={workingDays}
                    holidayByDate={holidayByDate}
                    aria-label="Due date"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">Quick deadline:</span>
                <DueDatePresetPills
                  value={draft.dueDate}
                  onChange={(dueDate) => patch({ dueDate })}
                  sprintEndDate={
                    draft.projectId !== '__none__'
                      ? sprints.find((s) => s.projectId === draft.projectId && s.status === 'active')?.endDate
                      : undefined
                  }
                />
              </div>

              {draft.startDate && draft.dueDate && draft.dueDate < draft.startDate && (
                <p className="text-xs text-red-600 dark:text-red-400 flex items-center gap-1">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  <span>Due date cannot be earlier than start date.</span>
                </p>
              )}
            </div>
          </div>

          <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={!draft.title.trim() || Boolean(draft.startDate && draft.dueDate && draft.dueDate < draft.startDate)}
            >
              New Issue
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
