import React, { useState } from 'react';
import { ArrowUpRight, CheckCircle2, Clock, Copy, Inbox, Layers, Lock, Plus, XCircle } from 'lucide-react';
import { Button } from '../../components/ui/button';
import type { CalendarHolidayMarker } from '../../components/ui/calendar';
import { DatePicker } from '../../components/ui/date-picker';
import { Select, type SelectOption } from '../../components/ui/select';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { cn } from '../../lib/cn';
import { WORKSPACE_TODAY_ISO, addDaysIso, formatTaskDueDate, isTaskOverdue } from '../../lib/taskDates';
import type { TaskItem, TaskPriority, TaskProject, TaskSprint, UserProfile } from '../../types/achilles';
import { GrowingText, Person, Prop, Section } from './taskDetailParts';
import { PriorityIcon, PriorityLabel, PRIORITY_TEXT, StatusBadge, TYPE_TEXT, TypeIcon } from './taskVisuals';

const PRIORITIES: TaskPriority[] = ['urgent', 'high', 'medium', 'low'];

const ProjectName: React.FC<{ project?: TaskProject; fallback?: string }> = ({ project, fallback = 'No project' }) =>
  project ? (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: project.color }} />
      <span className="truncate">{project.name}</span>
    </span>
  ) : (
    <span className="truncate text-fg-3">{fallback}</span>
  );

/** The queue: one quiet row per incoming issue, newest first, the open one highlighted. */
export const TriageQueue: React.FC<{
  issues: TaskItem[];
  projects: TaskProject[];
  getUser: (id: string) => UserProfile;
  fallbackReporterId: string;
  selectedId: string | null;
  onSelect: (id: string) => void;
  empty: React.ReactNode;
}> = ({ issues, projects, getUser, fallbackReporterId, selectedId, onSelect, empty }) => (
  <div className="w-[360px] max-w-[44%] shrink-0 overflow-y-auto border-r border-border px-2 pb-24 pt-1">
    {issues.length === 0 ? (
      <div className="px-4 py-14 text-center text-[13px] text-fg-3">{empty}</div>
    ) : (
      <ul className="space-y-0.5" aria-label="Triage queue">
        {issues.map((issue) => {
          const reporter = getUser(issue.reporterId ?? fallbackReporterId);
          const project = issue.projectId ? projects.find((p) => p.id === issue.projectId) : undefined;
          const selected = selectedId === issue.id;
          return (
            <li key={issue.id}>
              <button
                type="button"
                onClick={() => onSelect(issue.id)}
                aria-current={selected || undefined}
                className={cn(
                  'flex w-full flex-col gap-1.5 rounded-lg px-3 py-2.5 text-left cursor-pointer transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                  selected ? 'bg-brand-soft' : 'hover:bg-hover'
                )}
              >
                <span className="flex items-center gap-1.5 text-xs text-fg-3">
                  <TypeIcon type={issue.issueType} className="h-3 w-3" />
                  <span className="tabular-nums">{issue.key ?? 'New'}</span>
                  <span className="inline-flex" aria-label={`${PRIORITY_TEXT[issue.priority]} priority`}>
                    <PriorityIcon priority={issue.priority} className="h-3 w-3 text-fg-2" />
                  </span>
                  <span className="ml-auto shrink-0 tabular-nums">{issue.reportedAt || 'Just now'}</span>
                </span>
                <span className="line-clamp-2 text-[13.5px] font-medium leading-snug text-foreground">{issue.title}</span>
                <span className="flex min-w-0 items-center gap-2 text-xs text-fg-3">
                  <UserAvatar user={reporter} size="xs" />
                  <span className="truncate">{reporter.name}</span>
                  <span className="ml-auto flex min-w-0 max-w-[50%] items-center">
                    <ProjectName project={project} fallback="General" />
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    )}
  </div>
);

/** The queue's empty state: what is clear, and the two ways on (back to every project, or report one). */
export const TriageEmpty: React.FC<{ projectName?: string; onShowAll: () => void; onReport: () => void }> = ({
  projectName,
  onShowAll,
  onReport,
}) => (
  <span className="inline-flex flex-col items-center gap-2">
    <CheckCircle2 className="h-6 w-6 opacity-60" />
    {projectName ? `Nothing waiting in ${projectName}.` : 'Nothing waiting. The queue is clear.'}
    <span className="flex items-center gap-1 pt-1">
      {projectName && (
        <Button variant="ghost" size="sm" onClick={onShowAll}>
          Show all projects
        </Button>
      )}
      <Button variant="outline" size="sm" onClick={onReport}>
        <Plus className="h-3.5 w-3.5" />
        Report issue
      </Button>
    </span>
  </span>
);

export interface TriageReviewProps {
  issue: TaskItem;
  project?: TaskProject;
  lead?: UserProfile;
  reporter: UserProfile;
  canTriage: boolean;
  projects: TaskProject[];
  projectOptions: SelectOption[];
  assigneeOptions: SelectOption[];
  sprints: TaskSprint[];
  /** Where an issue without a project lands by default. */
  defaultProjectId: string;
  fallbackAssigneeId: string;
  getUser: (id: string) => UserProfile;
  onOpenSource: () => void;
  onAccept: (destination: 'backlog' | 'sprint', draft: { projectId: string; assigneeId: string; priority: TaskPriority; dueDate: string }) => void;
  onDecline: (decision: 'declined' | 'duplicate', note?: string) => void;
  weekStartsOn?: 0 | 1;
  workingDays?: readonly number[];
  holidayByDate?: ReadonlyMap<string, CalendarHolidayMarker>;
}

/**
 * One issue under review: what was reported, then the decision as a property list (project, owner,
 * priority, due) and the four outcomes. Mount it with `key={issue.id}` so the draft starts fresh.
 */
export const TriageReview: React.FC<TriageReviewProps> = (p) => {
  const { issue } = p;
  const startProject = issue.projectId ?? p.defaultProjectId;
  const activeSprintOf = (projectId: string) => p.sprints.find((s) => s.projectId === projectId && s.status === 'active');
  const [projectId, setProjectId] = useState(startProject);
  const [assigneeId, setAssigneeId] = useState(
    issue.assigneeId || p.projects.find((x) => x.id === startProject)?.leadId || p.fallbackAssigneeId
  );
  const [priority, setPriority] = useState<TaskPriority>(issue.priority);
  const [dueDate, setDueDate] = useState(issue.dueDate || activeSprintOf(startProject)?.endDate || '');
  const [note, setNote] = useState('');

  const activeSprint = activeSprintOf(projectId);
  const draftProject = p.projects.find((x) => x.id === projectId);
  const draft = { projectId, assigneeId, priority, dueDate };
  const presets = [
    { label: 'Today', value: WORKSPACE_TODAY_ISO },
    { label: 'Tomorrow', value: addDaysIso(WORKSPACE_TODAY_ISO, 1) },
    { label: 'In 3 days', value: addDaysIso(WORKSPACE_TODAY_ISO, 3) },
    ...(activeSprint ? [{ label: 'End of sprint', value: activeSprint.endDate }] : []),
  ];
  const late = isTaskOverdue(issue.dueDate, issue.completed, issue.status);

  return (
    <article aria-label={`${issue.key ?? 'Issue'} review`} className="mx-auto max-w-3xl px-8 pb-24 pt-5">
      <div className="flex min-h-8 flex-wrap items-center gap-2 text-[13px] text-fg-3">
        <TypeIcon type={issue.issueType} />
        <span>{TYPE_TEXT[issue.issueType ?? 'task']}</span>
        <span className="tabular-nums">· {issue.key ?? 'New'}</span>
        <StatusBadge status="triage" className="ml-1" />
        <span className="inline-flex items-center gap-1">
          <Clock className="h-3.5 w-3.5" />
          {p.lead ? `Waiting for ${p.lead.name}` : 'Needs a project'}
        </span>
        {issue.sourceModule !== 'tasks' && (
          <Button variant="ghost" size="sm" onClick={p.onOpenSource} className="-mr-3 ml-auto max-w-[260px]">
            <span className="truncate">Open in {issue.sourceLabel}</span>
            <ArrowUpRight className="h-3.5 w-3.5 shrink-0" />
          </Button>
        )}
      </div>

      <h2 className="mt-3 text-xl font-semibold leading-snug tracking-[-0.02em] text-foreground">{issue.title}</h2>
      <div className="mt-2 flex min-w-0 items-center gap-2 text-[13px] text-fg-3">
        <UserAvatar user={p.reporter} size="xs" />
        <span className="truncate">
          <span className="text-fg-2">{p.reporter.name}</span> · via {issue.sourceLabel} · {issue.reportedAt || 'Just now'}
          {issue.dueDate && (
            <>
              {' · '}
              <span className={cn(late && 'cal-tone-red font-medium text-[var(--ce-text)]')}>Due {formatTaskDueDate(issue.dueDate)}</span>
            </>
          )}
        </span>
      </div>

      {(issue.environment || issue.stepsToReproduce || issue.notes) && (
        <Section title="Report">
          <dl className="grid grid-cols-[112px_minmax(0,1fr)] gap-x-3 gap-y-0.5">
            {issue.environment && (
              <Prop label="Environment">
                <span className="truncate text-[13px] text-foreground">{issue.environment}</span>
              </Prop>
            )}
          </dl>
          {issue.stepsToReproduce && (
            <div className="mt-3">
              <h4 className="text-[13px] text-fg-3">Steps to reproduce</h4>
              <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-fg-2">{issue.stepsToReproduce}</p>
            </div>
          )}
          {issue.notes && (
            <div className="mt-3">
              <h4 className="text-[13px] text-fg-3">Notes</h4>
              <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-fg-2">{issue.notes}</p>
            </div>
          )}
        </Section>
      )}

      <Section
        title="Decision"
        aside={
          !p.canTriage && (
            <Tooltip content={`Only org admins, the project lead${p.lead ? ` (${p.lead.name})` : ''} or the owner team lead can decide.`}>
              <span className="inline-flex items-center gap-1">
                <Lock className="h-3 w-3" />
                View only
              </span>
            </Tooltip>
          )
        }
      >
        <fieldset disabled={!p.canTriage} className={cn('min-w-0', !p.canTriage && 'opacity-60')}>
          <dl className="grid grid-cols-[112px_minmax(0,1fr)] gap-x-3 gap-y-0.5">
            <Prop label="Project">
              <Select
                variant="property"
                value={projectId}
                onValueChange={(next) => {
                  setProjectId(next);
                  const lead = p.projects.find((x) => x.id === next)?.leadId;
                  if (lead) setAssigneeId(lead);
                }}
                options={p.projectOptions}
                renderValue={() => <ProjectName project={draftProject} fallback="Pick a project" />}
                aria-label="Project"
                disabled={!p.canTriage}
              />
            </Prop>
            <Prop label="Assignee">
              <Select
                variant="property"
                value={assigneeId}
                onValueChange={setAssigneeId}
                options={p.assigneeOptions}
                renderValue={(_, v) => <Person id={v} getUser={p.getUser} />}
                renderOption={(o) => <Person id={o.value} getUser={p.getUser} />}
                aria-label="Assignee"
                disabled={!p.canTriage}
              />
            </Prop>
            <Prop label="Priority">
              <Select
                variant="property"
                value={priority}
                onValueChange={setPriority}
                options={PRIORITIES.map((x) => ({ value: x, label: PRIORITY_TEXT[x] }))}
                renderValue={(_, v) => <PriorityLabel priority={v} />}
                renderOption={(o) => <PriorityLabel priority={o.value} />}
                aria-label="Priority"
                disabled={!p.canTriage}
              />
            </Prop>
            <Prop label="Due">
              <DatePicker
                variant="property"
                clearable
                value={dueDate}
                onValueChange={setDueDate}
                presets={presets}
                placeholder="Add due date"
                weekStartsOn={p.weekStartsOn}
                workingDays={p.workingDays}
                holidayByDate={p.holidayByDate}
                disabled={!p.canTriage}
                aria-label="Due date"
              />
            </Prop>
          </dl>
          <GrowingText
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Add a note, or the key it duplicates (WEB-102)…"
            aria-label="Decision note"
            className="mt-2 text-sm text-foreground"
          />

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => p.onDecline('declined', note.trim() || undefined)}
              className="cal-tone-red -ml-3 text-[var(--ce-text)] hover:bg-[var(--ce-bg)] hover:text-[var(--ce-text)]"
            >
              <XCircle className="h-3.5 w-3.5" />
              Decline
            </Button>
            <Button variant="ghost" size="sm" onClick={() => p.onDecline('duplicate', note.trim() || undefined)}>
              <Copy className="h-3.5 w-3.5" />
              Duplicate
            </Button>
            <span className="flex-1" />
            <Button variant="outline" size="sm" onClick={() => p.onAccept('backlog', draft)}>
              <Layers className="h-3.5 w-3.5" />
              Accept to backlog
            </Button>
            <Tooltip content={`${draftProject?.name ?? 'This project'} has no active sprint`} disabled={!!activeSprint}>
              <span className="inline-flex">
                <Button size="sm" disabled={!activeSprint} onClick={() => p.onAccept('sprint', draft)}>
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  {activeSprint ? `Add to ${activeSprint.name}` : 'Add to sprint'}
                </Button>
              </span>
            </Tooltip>
          </div>
        </fieldset>
      </Section>

      {(issue.activityLog?.length ?? 0) > 0 && (
        <Section title="Activity">
          <ol className="space-y-2.5">
            {(issue.activityLog ?? []).map((entry) => (
              <li key={entry.id} className="flex items-center gap-2.5 text-[13px] text-fg-2">
                <UserAvatar user={p.getUser(entry.actorId)} size="xs" />
                <span className="min-w-0 flex-1 truncate">{entry.text}</span>
                <span className="shrink-0 text-xs tabular-nums text-fg-3">{entry.timestamp}</span>
              </li>
            ))}
          </ol>
        </Section>
      )}
    </article>
  );
};

/** The right pane before anything is picked. */
export const TriageIdle: React.FC = () => (
  <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-[13px] text-fg-3">
    <Inbox className="h-7 w-7 opacity-50" />
    Pick an issue to review it.
  </div>
);
