import React, { useEffect, useState } from 'react';
import { Calendar } from 'lucide-react';
import type { CalendarHolidayMarker } from '../../components/ui/calendar';
import { DatePicker } from '../../components/ui/date-picker';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { Select, type SelectOption } from '../../components/ui/select';
import type { TaskIssueType, TaskPriority, TaskSprint } from '../../types/achilles';
import { PRIORITY_SELECT_OPTIONS, REPORT_TYPE_SELECT_OPTIONS, DueDatePresetPills } from './TaskDialogParts';

export interface ReportedIssueInput {
  title: string;
  projectId?: string;
  issueType: TaskIssueType;
  priority: TaskPriority;
  dueDate?: string;
  environment?: string;
  stepsToReproduce?: string;
  assigneeId?: string;
}

export interface ReportIssueDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultProjectId: string;
  projectOptions: SelectOption[];
  assigneeOptions: SelectOption[];
  sprints: TaskSprint[];
  weekStartsOn?: 0 | 1;
  workingDays?: readonly number[];
  holidayByDate?: ReadonlyMap<string, CalendarHolidayMarker>;
  onSubmit: (input: ReportedIssueInput) => void;
}

export const ReportIssueDialog: React.FC<ReportIssueDialogProps> = ({
  open,
  onOpenChange,
  defaultProjectId,
  projectOptions,
  assigneeOptions,
  sprints,
  weekStartsOn,
  workingDays,
  holidayByDate,
  onSubmit,
}) => {
  const [title, setTitle] = useState('');
  const [type, setType] = useState<TaskIssueType>('bug');
  const [priority, setPriority] = useState<TaskPriority>('medium');
  const [projectId, setProjectId] = useState('__general__');
  const [assigneeId, setAssigneeId] = useState('__auto__');
  const [dueDate, setDueDate] = useState('');
  const [environment, setEnvironment] = useState('');
  const [steps, setSteps] = useState('');

  useEffect(() => {
    if (!open) return;
    setTitle('');
    setType('bug');
    setPriority('medium');
    setProjectId(defaultProjectId);
    setAssigneeId('__auto__');
    setDueDate('');
    setEnvironment('');
    setSteps('');
  }, [open, defaultProjectId]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    onSubmit({
      title: title.trim(),
      projectId: projectId === '__general__' ? undefined : projectId,
      issueType: type,
      priority,
      dueDate: dueDate || undefined,
      environment: environment.trim() || undefined,
      stepsToReproduce: steps.trim() || undefined,
      assigneeId: assigneeId === '__auto__' ? undefined : assigneeId,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Report Issue"
        description="Submit a bug or issue to Triage. A Project Lead will review, assign, and schedule it."
        className="max-w-lg p-0 overflow-hidden max-h-[82vh] flex flex-col"
      >
        <form onSubmit={submit} className="flex flex-col min-h-0 flex-1 overflow-hidden">
          <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
            <label className="space-y-1.5 block">
              <span className="text-xs font-medium text-muted-foreground block">Issue Title</span>
              <input
                type="text"
                autoFocus
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Checkout 3DS redirect stalls on iOS Safari"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
              />
            </label>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Type</span>
                <Select value={type} onValueChange={setType} options={REPORT_TYPE_SELECT_OPTIONS} aria-label="Report issue type" className="w-full" />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Priority</span>
                <Select value={priority} onValueChange={setPriority} options={PRIORITY_SELECT_OPTIONS} aria-label="Report priority" className="w-full" />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Target Project</span>
                <Select value={projectId} onValueChange={setProjectId} options={projectOptions} aria-label="Target project" className="w-full" />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground block">Assignee</span>
                <Select value={assigneeId} onValueChange={setAssigneeId} options={assigneeOptions} aria-label="Report assignee" className="w-full" />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
              <label className="space-y-1.5 block">
                <span className="text-xs font-medium text-muted-foreground block">
                  Environment <span className="opacity-70">(optional)</span>
                </span>
                <input
                  type="text"
                  value={environment}
                  onChange={(e) => setEnvironment(e.target.value)}
                  placeholder="e.g. iOS 18 Safari · Production"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                />
              </label>

              <div className="space-y-1.5 block">
                <span className="text-xs font-medium text-muted-foreground inline-flex items-center gap-1">
                  <Calendar className="h-3.5 w-3.5" /> Target Due Date <span className="opacity-70">(optional)</span>
                </span>
                <DatePicker
                  className="w-full"
                  value={dueDate}
                  onValueChange={setDueDate}
                  clearable
                  weekStartsOn={weekStartsOn}
                  workingDays={workingDays}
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
                    ? sprints.find((s) => s.projectId === projectId && s.status === 'active')?.endDate
                    : undefined
                }
              />
            </div>

            <label className="space-y-1.5 block">
              <span className="text-xs font-medium text-muted-foreground block">Steps to Reproduce / Details</span>
              <textarea
                rows={4}
                value={steps}
                onChange={(e) => setSteps(e.target.value)}
                placeholder="1. Open...&#10;2. Click...&#10;Expected vs actual behavior..."
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary resize-none"
              />
            </label>
          </div>

          <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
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
