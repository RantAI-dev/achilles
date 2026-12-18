import React, { useMemo, useState } from 'react';
import { Calendar } from 'lucide-react';
import { useOrgCalendarSettings } from '../../../api/queries/useCalendar';
import { Button } from '../../../components/ui/button';
import { DatePicker } from '../../../components/ui/date-picker';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import { Select, type SelectOption } from '../../../components/ui/select';
import { addDaysIso, WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskIssueType, TaskPriority } from '../../../types/achilles';

const REPORT_TYPE_SELECT_OPTIONS: SelectOption[] = [
  { value: 'bug', label: 'Bug' },
  { value: 'task', label: 'Task' },
  { value: 'story', label: 'Story' },
];
const PRIORITY_SELECT_OPTIONS: SelectOption[] = [
  { value: 'urgent', label: 'Urgent' },
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
];

const DueDatePresetPills: React.FC<{ value: string; onChange: (next: string) => void; sprintEndDate?: string }> = ({
  value,
  onChange,
  sprintEndDate,
}) => {
  const presets = [
    { label: 'Today', iso: WORKSPACE_TODAY_ISO },
    { label: 'Tomorrow', iso: addDaysIso(WORKSPACE_TODAY_ISO, 1) },
    { label: '+3d', iso: addDaysIso(WORKSPACE_TODAY_ISO, 3) },
    ...(sprintEndDate !== undefined
      ? [{ label: 'End of Sprint', iso: sprintEndDate || addDaysIso(WORKSPACE_TODAY_ISO, 13) }]
      : []),
  ];
  return (
    <div className="flex flex-wrap items-center gap-1">
      {presets.map((preset) => {
        const active = value === preset.iso;
        return (
          <button
            key={preset.label}
            type="button"
            onClick={() => onChange(preset.iso)}
            className={`rounded border px-1.5 py-0.5 text-[11px] font-medium transition-colors duration-150 cursor-pointer ${
              active
                ? 'border-primary/40 bg-primary/10 text-primary'
                : 'border-border bg-muted/40 text-muted-foreground hover:bg-muted/70 hover:text-foreground'
            }`}
          >
            {preset.label}
          </button>
        );
      })}
      <button
        type="button"
        disabled={!value}
        onClick={() => onChange('')}
        className="rounded border border-border bg-background px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground hover:bg-muted/50 hover:text-foreground transition-colors duration-150 cursor-pointer disabled:opacity-40 disabled:pointer-events-none"
      >
        Clear
      </button>
    </div>
  );
};

export const LegacyReportIssueDialog: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
}> = ({ open, onOpenChange }) => {
  const { currentUser, users, projects, sprints, teams, reportIssue, setTaskScope, setSelectedTaskId, showToast } =
    useAchilles();
  const calSettings = useOrgCalendarSettings();
  const holidayByDate = useMemo(
    () => new Map(calSettings.holidays.map((h) => [h.date, h] as const)),
    [calSettings.holidays],
  );
  const [title, setTitle] = useState('');
  const [type, setType] = useState<TaskIssueType>('bug');
  const [priority, setPriority] = useState<TaskPriority>('medium');
  const [projectId, setProjectId] = useState('__general__');
  const [assigneeId, setAssigneeId] = useState('__auto__');
  const [dueDate, setDueDate] = useState('');
  const [environment, setEnvironment] = useState('');
  const [steps, setSteps] = useState('');

  const viewableProjects = useMemo(
    () => projects.filter((project) => project.status !== 'archived'),
    [projects],
  );
  const projectOptions: SelectOption[] = [
    { value: '__general__', label: 'General Triage (Auto-route)' },
    ...viewableProjects.map((project) => ({ value: project.id, label: `${project.key} · ${project.name}` })),
  ];
  const assigneeOptions: SelectOption[] = [
    { value: '__auto__', label: 'Auto-route to Project Lead' },
    ...users.map((user) => ({ value: user.id, label: user.name })),
  ];

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!title.trim()) return;
    const created = reportIssue({
      title: title.trim(),
      projectId: projectId === '__general__' ? undefined : projectId,
      issueType: type,
      priority,
      dueDate: dueDate || undefined,
      environment: environment.trim() || undefined,
      stepsToReproduce: steps.trim() || undefined,
      assigneeId: assigneeId === '__auto__' ? undefined : assigneeId,
    });
    setTitle('');
    setType('bug');
    setPriority('medium');
    setEnvironment('');
    setSteps('');
    setDueDate('');
    onOpenChange(false);
    setTaskScope('triage');
    setSelectedTaskId(created.id);
    showToast('Issue reported', 'Sent to triage for review.', 'success');
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Report Issue"
        description="Submit a bug or issue to Triage. A Project Lead will review, assign, and schedule it."
        className="max-w-lg overflow-hidden p-0 max-h-[82vh] flex flex-col"
      >
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
            <label className="block space-y-1.5">
              <span className="block text-xs font-medium text-muted-foreground">Issue Title</span>
              <input
                type="text"
                autoFocus
                required
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="e.g. Checkout 3DS redirect stalls on iOS Safari"
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
              />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-muted-foreground">Type</span>
                <Select value={type} onValueChange={(value) => setType(value as TaskIssueType)} options={REPORT_TYPE_SELECT_OPTIONS} aria-label="Report issue type" className="w-full" />
              </div>
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-muted-foreground">Priority</span>
                <Select value={priority} onValueChange={(value) => setPriority(value as TaskPriority)} options={PRIORITY_SELECT_OPTIONS} aria-label="Report priority" className="w-full" />
              </div>
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-muted-foreground">Target Project</span>
                <Select value={projectId} onValueChange={setProjectId} options={projectOptions} aria-label="Target project" className="w-full" />
              </div>
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-muted-foreground">Assignee</span>
                <Select value={assigneeId} onValueChange={setAssigneeId} options={assigneeOptions} aria-label="Report assignee" className="w-full" />
              </div>
            </div>
            <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2">
              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-muted-foreground">
                  Environment <span className="opacity-70">(optional)</span>
                </span>
                <input
                  type="text"
                  value={environment}
                  onChange={(event) => setEnvironment(event.target.value)}
                  placeholder="e.g. iOS 18 Safari · Production"
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
                />
              </label>
              <div className="block space-y-1.5">
                <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
                  <Calendar className="h-3.5 w-3.5" /> Target Due Date <span className="opacity-70">(optional)</span>
                </span>
                <DatePicker
                  className="w-full"
                  value={dueDate}
                  onValueChange={setDueDate}
                  clearable
                  weekStartsOn={calSettings.weekStartsOn}
                  workingDays={calSettings.workingDays}
                  holidayByDate={holidayByDate}
                  aria-label="Target due date"
                />
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">Requested deadline:</span>
              <DueDatePresetPills
                value={dueDate}
                onChange={setDueDate}
                sprintEndDate={
                  projectId !== '__general__'
                    ? sprints.find((sprint) => sprint.projectId === projectId && sprint.status === 'active')?.endDate
                    : undefined
                }
              />
            </div>
            <label className="block space-y-1.5">
              <span className="block text-xs font-medium text-muted-foreground">Steps to Reproduce / Details</span>
              <textarea
                rows={4}
                value={steps}
                onChange={(event) => setSteps(event.target.value)}
                placeholder="1. Open...&#10;2. Click...&#10;Expected vs actual behavior..."
                className="w-full resize-none rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
              />
            </label>
            {teams.length === 0 && (
              <p className="text-xs text-fg-3">General triage is available to team leads and admins.</p>
            )}
            {currentUser.orgRole === 'guest' && (
              <p className="text-xs text-fg-3">Guests can report issues through Requests.</p>
            )}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!title.trim()}>
              Submit to Triage
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
