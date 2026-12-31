import React, { useState } from 'react';
import { Check, CircleAlert, CopyCheck, Lock, MessageSquareText, MoreHorizontal, Send } from 'lucide-react';
import { canViewProject } from '../../lib/permissions';
import { useAchilles } from '../../store/AchillesContext';
import { Button } from '../../components/ui/button';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../../components/ui/menu';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { PriorityIcon } from '../tasks/taskVisuals';
import { Select, type SelectOption } from '../../components/ui/select';
import type { TaskPriority } from '../../types/achilles';
import { accessibleTasksForAssignment } from './requestsModel';
import { useRequests } from './useRequests';
import type { RequestView } from './requestsTypes';
import { RequestOutcome } from './RequestOutcome';

type TriageAction = 'accept' | 'decline' | 'duplicate' | 'reassign' | 'request_info';

// Accept and Decline sit on the box; the rarer decisions wait behind ⋯.
const MORE: Array<{ id: TriageAction; label: string; icon: React.FC<{ className?: string }> }> = [
  { id: 'duplicate', label: 'Mark as duplicate', icon: CopyCheck },
  { id: 'reassign', label: 'Move to another team', icon: Send },
  { id: 'request_info', label: 'Request revision', icon: MessageSquareText },
];

const TITLE: Record<TriageAction, string> = {
  accept: 'Accept as work',
  decline: 'Decline request',
  duplicate: 'Mark as duplicate',
  reassign: 'Move to another team',
  request_info: 'Request revision',
};

const fieldClass =
  'w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10';

/** One labelled row of the decision box: the label on the left, its value as a borderless pick. */
const Row: React.FC<{ label: string; htmlFor: string; children: React.ReactNode }> = ({ label, htmlFor, children }) => (
  <div className="flex min-h-9 items-center gap-3">
    <label htmlFor={htmlFor} className="w-24 shrink-0 text-[13px] text-fg-3">
      {label}
    </label>
    <div className="min-w-0 flex-1">{children}</div>
  </div>
);

const PRIORITY_OPTIONS: SelectOption<TaskPriority>[] = [
  { value: 'urgent', label: 'Urgent' },
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
];

export const TriageReviewPanel: React.FC<{ request: RequestView }> = ({
  request,
}) => {
  const { ops, users, teams, projects, tasks } = useRequests();
  const { currentUser } = useAchilles();
  const [action, setAction] = useState<TriageAction>('accept');
  const [error, setError] = useState('');
  const [reason, setReason] = useState('');

  const visibleProjects = projects.filter(
    (project) =>
      project.status !== 'archived' && canViewProject(currentUser, project, teams)
  );
  const currentTeam = request.teamId
    ? teams.find((team) => team.id === request.teamId)
    : undefined;
  const initialProjectId =
    request.projectId && visibleProjects.some((p) => p.id === request.projectId)
      ? request.projectId
      : '';
  const [projectId, setProjectId] = useState(initialProjectId);
  const selectedProject = projectId
    ? projects.find((project) => project.id === projectId)
    : undefined;
  const assigneeOptions: SelectOption[] = users
    .filter(
      (user) =>
        user.orgRole !== 'guest' &&
        (!selectedProject || canViewProject(user, selectedProject, teams))
    )
    .map((user) => ({ value: user.id, label: user.name }));
  const defaultAssignee =
    request.assigneeId ??
    selectedProject?.leadId ??
    currentTeam?.leadId ??
    currentUser.id;
  const [assigneeId, setAssigneeId] = useState(defaultAssignee);
  const effectiveAssigneeId = assigneeOptions.some((o) => o.value === assigneeId)
    ? assigneeId
    : assigneeOptions[0]?.value ?? currentUser.id;
  const [priority, setPriority] = useState<TaskPriority>(request.priority ?? 'medium');

  const duplicateOptions: SelectOption[] = accessibleTasksForAssignment(
    currentUser,
    tasks,
    projects,
    teams
  )
    .filter((task) => task.id !== request.resultItemId)
    .map((task) => ({
      value: task.id,
      label: `${task.key ? `${task.key} · ` : ''}${task.title}`,
    }));
  const [duplicateOfId, setDuplicateOfId] = useState(duplicateOptions[0]?.value ?? '');
  const effectiveDuplicateId = duplicateOptions.some((o) => o.value === duplicateOfId)
    ? duplicateOfId
    : duplicateOptions[0]?.value ?? '';

  const teamOptions: SelectOption[] = teams
    .filter((team) => team.id !== request.teamId)
    .map((team) => ({ value: team.id, label: team.name }));
  const [teamId, setTeamId] = useState(teamOptions[0]?.value ?? '');
  const effectiveTeamId = teamOptions.some((o) => o.value === teamId)
    ? teamId
    : teamOptions[0]?.value ?? '';

  if (request.decision !== 'pending' && request.decision !== 'needs_info') {
    return <RequestOutcome request={request} />;
  }

  if (!request.canTriage) {
    return (
      <section
        aria-label="Triage status"
        className="flex items-center gap-2 rounded-lg border border-border bg-muted/25 px-3.5 py-3 text-xs text-fg-2"
      >
        <Lock className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
        Only an authorized reviewer for this queue can triage this request.
      </section>
    );
  }

  const run = () => {
    if (action === 'accept') {
      if (!effectiveAssigneeId) {
        setError('Choose an assignee for the work item.');
        return;
      }
      const result = ops.triage(request.id, 'accept', {
        projectId: projectId || null,
        assigneeId: effectiveAssigneeId,
        priority,
      });
      if (!result.ok) {
        setError(result.error ?? 'The request could not be accepted.');
        return;
      }
      setError('');
      setReason('');
      return;
    }
    if (action === 'decline') {
      if (!reason.trim()) {
        setError('Add a reason for declining this request.');
        return;
      }
      const result = ops.triage(request.id, 'decline', { reason: reason.trim() });
      if (!result.ok) {
        setError(result.error ?? 'The request could not be declined.');
        return;
      }
      setError('');
      setReason('');
      return;
    }
    if (action === 'duplicate') {
      if (!effectiveDuplicateId) {
        setError('Choose an existing work item.');
        return;
      }
      const result = ops.triage(request.id, 'duplicate', {
        duplicateOfId: effectiveDuplicateId,
        reason: reason.trim() || undefined,
      });
      if (!result.ok) {
        setError(result.error ?? 'The duplicate decision could not be recorded.');
        return;
      }
      setError('');
      setReason('');
      return;
    }
    if (action === 'reassign') {
      if (!effectiveTeamId) {
        setError('Choose a destination team.');
        return;
      }
      if (!reason.trim()) {
        setError('Add a reason for moving this request.');
        return;
      }
      const result = ops.triage(request.id, 'reassign', {
        teamId: effectiveTeamId,
        reason: reason.trim(),
      });
      if (!result.ok) {
        setError(result.error ?? 'The request could not be moved.');
        return;
      }
      setError('');
      setReason('');
      return;
    }
    if (!reason.trim()) {
      setError('Explain what the reporter should revise.');
      return;
    }
    const result = ops.triage(request.id, 'request_info', {
      reason: reason.trim(),
    });
    if (!result.ok) {
      setError(result.error ?? 'The revision request could not be recorded.');
      return;
    }
    setError('');
    setReason('');
  };

  const reasonLabel =
    action === 'decline'
      ? 'Reason for declining'
      : action === 'reassign'
        ? 'Reason for moving'
        : action === 'request_info'
          ? 'What should the reporter revise?'
          : 'Note (optional)';
  const submitLabel =
    action === 'accept'
      ? 'Accept'
      : action === 'decline'
        ? 'Decline request'
        : action === 'duplicate'
          ? 'Mark duplicate'
          : action === 'reassign'
            ? 'Move to team'
            : 'Send revision request';

  const choose = (next: TriageAction) => {
    setAction(next);
    setError('');
  };
  const project = (id: string) => projects.find((p) => p.id === id);

  return (
    <section aria-label="Triage decision" className="space-y-3">
      {request.decision === 'needs_info' && request.reason && (
        <div className="rounded-md bg-muted/40 px-3.5 py-3 text-sm text-fg-2">
          <p className="font-medium text-foreground">Revision requested</p>
          <p className="mt-1 leading-relaxed">{request.reason}</p>
        </div>
      )}
      <div className="rounded-xl bg-muted/50 p-4">
        <div className="mb-2 flex h-7 items-center gap-2">
          <h3 className="flex-1 text-[13px] font-semibold text-foreground">{TITLE[action]}</h3>
          <MenuRoot>
            <Tooltip content="More decisions" side="bottom">
              <MenuTrigger
                aria-label="More decisions"
                className="grid h-7 w-7 place-items-center rounded-md text-fg-2 transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <MoreHorizontal className="h-4 w-4" />
              </MenuTrigger>
            </Tooltip>
            <MenuContent side="bottom" align="end" className="min-w-52">
              {MORE.map((item) => (
                <MenuItem key={item.id} onClick={() => choose(item.id)}>
                  <item.icon className="h-4 w-4 text-fg-2" />
                  {item.label}
                </MenuItem>
              ))}
            </MenuContent>
          </MenuRoot>
        </div>

        {action === 'accept' && (
          <div className="space-y-0.5">
            <Row label="Project" htmlFor="triage-project">
              <Select
                id="triage-project"
                variant="property"
                value={projectId}
                onValueChange={(next) => setProjectId(next)}
                options={[{ value: '', label: 'No project' }, ...visibleProjects.map((p) => ({ value: p.id, label: p.name }))]}
                renderValue={(o) => (
                  <span className="inline-flex min-w-0 items-center gap-2">
                    {projectId && <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: project(projectId)?.color }} aria-hidden="true" />}
                    <span className="truncate">{o?.label ?? 'No project'}</span>
                  </span>
                )}
                aria-label="Project"
                className="w-full"
              />
            </Row>
            <Row label="Assignee" htmlFor="triage-assignee">
              <Select
                id="triage-assignee"
                variant="property"
                value={effectiveAssigneeId}
                onValueChange={(next) => setAssigneeId(next)}
                options={assigneeOptions}
                renderValue={(o) => {
                  const user = users.find((u) => u.id === o?.value);
                  return (
                    <span className="inline-flex min-w-0 items-center gap-2">
                      {user && <UserAvatar user={user} size="xs" />}
                      <span className="truncate">{o?.label}</span>
                    </span>
                  );
                }}
                aria-label="Assignee"
                className="w-full"
              />
            </Row>
            <Row label="Priority" htmlFor="triage-priority">
              <Select
                id="triage-priority"
                variant="property"
                value={priority}
                onValueChange={(next) => setPriority(next)}
                options={PRIORITY_OPTIONS}
                renderValue={(o) => (
                  <span className="inline-flex items-center gap-2">
                    <PriorityIcon priority={priority} className="h-3.5 w-3.5" />
                    {o?.label}
                  </span>
                )}
                aria-label="Priority"
                className="w-full"
              />
            </Row>
          </div>
        )}

        {action === 'duplicate' && (
          <Row label="Same as" htmlFor="triage-duplicate">
            {duplicateOptions.length > 0 ? (
              <Select
                id="triage-duplicate"
                variant="property"
                value={effectiveDuplicateId}
                onValueChange={(next) => setDuplicateOfId(next)}
                options={duplicateOptions}
                aria-label="Existing work item"
                className="w-full"
              />
            ) : (
              <p className="text-xs text-fg-3">No accessible work items are available to link.</p>
            )}
          </Row>
        )}

        {action === 'reassign' && (
          <Row label="Team" htmlFor="triage-team">
            {teamOptions.length > 0 ? (
              <Select
                id="triage-team"
                variant="property"
                value={effectiveTeamId}
                onValueChange={(next) => setTeamId(next)}
                options={teamOptions}
                aria-label="Destination team"
                className="w-full"
              />
            ) : (
              <p className="text-xs text-fg-3">No other teams are available.</p>
            )}
          </Row>
        )}

        {action !== 'accept' && (
          <div className="mt-2">
            <label htmlFor={`triage-reason-${request.id}`} className="sr-only">
              {reasonLabel}
            </label>
            <textarea
              id={`triage-reason-${request.id}`}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={2}
              placeholder={
                action === 'reassign'
                  ? 'Why is another team better placed?'
                  : action === 'duplicate'
                    ? 'Note (optional)'
                    : action === 'decline'
                      ? 'Why is this declined?'
                      : 'What should the reporter revise?'
              }
              className={`${fieldClass} resize-none py-2`}
            />
          </div>
        )}

        {error && (
          <p role="alert" className="mt-2 flex items-start gap-1.5 text-xs text-rose-700 dark:text-rose-300">
            <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {error}
          </p>
        )}
        <div className="mt-3 flex justify-end gap-1.5">
          {action === 'accept' ? (
            <Button variant="ghost" size="sm" onClick={() => choose('decline')}>
              Decline
            </Button>
          ) : (
            <Button variant="ghost" size="sm" onClick={() => choose('accept')}>
              Cancel
            </Button>
          )}
          <Button
            size="sm"
            onClick={run}
            disabled={(action === 'duplicate' && duplicateOptions.length === 0) || (action === 'reassign' && teamOptions.length === 0)}
          >
            {action === 'accept' && <Check className="h-4 w-4" aria-hidden="true" />}
            {submitLabel}
          </Button>
        </div>
      </div>
    </section>
  );
};
