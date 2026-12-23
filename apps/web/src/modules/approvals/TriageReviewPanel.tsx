import React, { useState } from 'react';
import { CircleAlert, Lock } from 'lucide-react';
import { canViewProject } from '../../lib/permissions';
import { useAchilles } from '../../store/AchillesContext';
import { Button } from '../../components/ui/button';
import { Select, type SelectOption } from '../../components/ui/select';
import type { TaskPriority } from '../../types/achilles';
import { accessibleTasksForAssignment } from './requestsModel';
import { useRequests } from './useRequests';
import type { RequestView } from './requestsTypes';
import { RequestOutcome } from './RequestOutcome';

type TriageAction = 'accept' | 'decline' | 'duplicate' | 'reassign' | 'request_info';

const ACTIONS: Array<{ id: TriageAction; label: string }> = [
  { id: 'accept', label: 'Accept' },
  { id: 'decline', label: 'Decline' },
  { id: 'duplicate', label: 'Duplicate' },
  { id: 'reassign', label: 'Move queue' },
  { id: 'request_info', label: 'Request revision' },
];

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
      ? 'Accept & create work'
      : action === 'decline'
        ? 'Decline request'
        : action === 'duplicate'
          ? 'Mark duplicate'
          : action === 'reassign'
            ? 'Move to team'
            : 'Send revision request';

  return (
    <section aria-label="Triage decision" className="space-y-4">
      {request.decision === 'needs_info' && request.reason && (
        <div className="rounded-md bg-muted/40 px-3.5 py-3 text-sm text-fg-2">
          <p className="font-medium text-foreground">Revision requested</p>
          <p className="mt-1 leading-relaxed">{request.reason}</p>
        </div>
      )}
      <div role="group" aria-label="Triage decision" className="flex flex-wrap gap-1.5">
        {ACTIONS.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={action === item.id}
            onClick={() => {
              setAction(item.id);
              setError('');
            }}
            className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
              action === item.id
                ? 'bg-brand-soft text-brand-text'
                : 'text-fg-2 hover:bg-hover hover:text-foreground'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {action === 'accept' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor="triage-project" className="block text-xs font-medium text-foreground">
              Project
            </label>
            <Select
              id="triage-project"
              value={projectId}
              onValueChange={(next) => setProjectId(next)}
              options={[
                { value: '', label: 'No project' },
                ...visibleProjects.map((project) => ({
                  value: project.id,
                  label: project.name,
                })),
              ]}
              aria-label="Project"
              className="w-full"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="triage-assignee" className="block text-xs font-medium text-foreground">
              Assignee
            </label>
            <Select
              id="triage-assignee"
              value={effectiveAssigneeId}
              onValueChange={(next) => setAssigneeId(next)}
              options={assigneeOptions}
              aria-label="Assignee"
              className="w-full"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="triage-priority" className="block text-xs font-medium text-foreground">
              Priority
            </label>
            <Select
              id="triage-priority"
              value={priority}
              onValueChange={(next) => setPriority(next)}
              options={PRIORITY_OPTIONS}
              aria-label="Priority"
              className="w-full"
            />
          </div>
        </div>
      )}

      {action === 'duplicate' && (
        <div className="space-y-1.5">
          <label htmlFor="triage-duplicate" className="block text-xs font-medium text-foreground">
            Existing work item
          </label>
          {duplicateOptions.length > 0 ? (
            <Select
              id="triage-duplicate"
              value={effectiveDuplicateId}
              onValueChange={(next) => setDuplicateOfId(next)}
              options={duplicateOptions}
              aria-label="Existing work item"
              className="w-full"
            />
          ) : (
            <p className="text-xs text-fg-3">No accessible work items are available to link.</p>
          )}
        </div>
      )}

      {action === 'reassign' && (
        <div className="space-y-1.5">
          <label htmlFor="triage-team" className="block text-xs font-medium text-foreground">
            Destination team
          </label>
          {teamOptions.length > 0 ? (
            <Select
              id="triage-team"
              value={effectiveTeamId}
              onValueChange={(next) => setTeamId(next)}
              options={teamOptions}
              aria-label="Destination team"
              className="w-full"
            />
          ) : (
            <p className="text-xs text-fg-3">No other teams are available.</p>
          )}
        </div>
      )}

      {action !== 'accept' && action !== 'duplicate' && action !== 'reassign' && (
        <div className="space-y-1.5">
          <label htmlFor={`triage-reason-${request.id}`} className="block text-xs font-medium text-foreground">
            {reasonLabel}
          </label>
          <textarea
            id={`triage-reason-${request.id}`}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={2}
            className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10 resize-none"
          />
        </div>
      )}
      {(action === 'duplicate' || action === 'reassign') && (
        <div className="space-y-1.5">
          <label htmlFor={`triage-reason-${request.id}`} className="block text-xs font-medium text-foreground">
            {reasonLabel}
          </label>
          <input
            id={`triage-reason-${request.id}`}
            type="text"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={action === 'reassign' ? 'Why is another team better placed?' : 'Optional context'}
            className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10"
          />
        </div>
      )}

      {error && (
        <p
          role="alert"
          className="flex items-start gap-1.5 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
        >
          <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {error}
        </p>
      )}
      <div className="flex justify-end">
        <Button
          size="sm"
          onClick={run}
          disabled={
            (action === 'duplicate' && duplicateOptions.length === 0) ||
            (action === 'reassign' && teamOptions.length === 0)
          }
        >
          {submitLabel}
        </Button>
      </div>
    </section>
  );
};
