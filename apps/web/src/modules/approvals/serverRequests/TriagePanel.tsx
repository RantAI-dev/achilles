import React, { useMemo, useState } from 'react';
import { Lock } from 'lucide-react';
import type { DecideWorkRequest, WorkRequest } from '../../../api/clients/work/delivery';
import type { WorkProject, WorkTeamSummary } from '../../../api/clients/work/contexts';
import { Button } from '../../../components/ui/button';
import { Select, type SelectOption } from '../../../components/ui/select';
import { useRequestAction } from './useRequestAction';
import { useRequestClients, type RequestDirectoryState } from './data';
import { Alert } from './shared';
import { normalizePriority, PRIORITY_OPTIONS } from './model';
import type { ActorInfo } from './permissions';

type TriageAction = 'accept' | 'decline' | 'duplicate' | 'reroute';

const ACTIONS: Array<{ id: TriageAction; label: string }> = [
  { id: 'accept', label: 'Accept' },
  { id: 'decline', label: 'Decline' },
  { id: 'duplicate', label: 'Duplicate' },
  { id: 'reroute', label: 'Move queue' },
];

export const TriagePanel: React.FC<{
  request: WorkRequest;
  actor: ActorInfo;
  canTriage: boolean;
  directory: RequestDirectoryState;
  projects: readonly WorkProject[];
  teams: readonly WorkTeamSummary[];
  onUpdated: (request: WorkRequest) => void;
}> = ({ request, actor, canTriage, directory, projects, teams, onUpdated }) => {
  const { delivery } = useRequestClients();
  const action = useRequestAction();
  const [kind, setKind] = useState<TriageAction>('accept');
  const [localError, setLocalError] = useState('');
  const [reason, setReason] = useState('');
  const [priority, setPriority] = useState(normalizePriority(request.priority));
  const [acceptProjectId, setAcceptProjectId] = useState(request.projectId ?? '');
  const [assigneeId, setAssigneeId] = useState(request.reviewerId ?? actor.id);
  const [duplicateOfId, setDuplicateOfId] = useState('');
  const [rerouteProjectId, setRerouteProjectId] = useState(request.projectId ?? '');
  const [rerouteTeamId, setRerouteTeamId] = useState(request.destinationTeamId ?? '');

  const visibleProjects = projects.filter((project) => project.state !== 'archived');
  const assigneeOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = [];
    const seen = new Set<string>();
    for (const entry of directory.entries) {
      if (entry.role === 'guest' || seen.has(entry.id)) continue;
      seen.add(entry.id);
      options.push({ value: entry.id, label: entry.displayName });
    }
    if (!actor.isGuest && !seen.has(actor.id)) {
      options.push({ value: actor.id, label: actor.name });
    }
    return options;
  }, [actor, directory.entries]);
  const effectiveAssigneeId = assigneeOptions.some((option) => option.value === assigneeId)
    ? assigneeId
    : (assigneeOptions[0]?.value ?? actor.id);

  const acceptProjectOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = [];
    if (!request.projectId) options.push({ value: '', label: 'No project' });
    const seen = new Set<string>();
    const current = request.projectId && !visibleProjects.some((project) => project.id === request.projectId)
      ? { value: request.projectId, label: 'Current project' }
      : null;
    if (current) {
      options.push(current);
      seen.add(current.value);
    }
    for (const project of visibleProjects) {
      if (seen.has(project.id)) continue;
      options.push({ value: project.id, label: project.name });
    }
    return options;
  }, [request.projectId, visibleProjects]);

  const rerouteProjectOptions = useMemo<SelectOption[]>(
    () => [{ value: '', label: 'No project' }, ...visibleProjects.map((project) => ({ value: project.id, label: project.name }))],
    [visibleProjects],
  );

  const rerouteTeamOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = [{ value: '', label: 'No team' }];
    const seen = new Set<string>();
    if (request.destinationTeamId && !teams.some((team) => team.id === request.destinationTeamId)) {
      options.push({ value: request.destinationTeamId, label: 'Current team' });
      seen.add(request.destinationTeamId);
    }
    for (const team of teams) {
      if (seen.has(team.id)) continue;
      options.push({ value: team.id, label: team.name });
    }
    return options;
  }, [request.destinationTeamId, teams]);

  if (!canTriage) {
    return (
      <section aria-label="Triage decision">
        <p className="flex items-start gap-2 rounded-lg border border-border bg-muted/25 px-3.5 py-3 text-xs leading-relaxed text-fg-2">
          <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
          Only an authorized reviewer for this queue can triage this request.
        </p>
      </section>
    );
  }

  const fail = (message: string) => {
    setLocalError(message);
    return false;
  };

  const submit = () => {
    action.clearError();
    setLocalError('');
    let body: DecideWorkRequest;
    if (kind === 'accept') {
      if (!effectiveAssigneeId) return fail('Choose an assignee for the work item.');
      body = {
        expectedVersion: request.version,
        decision: 'accept',
        assigneeId: effectiveAssigneeId,
        projectId: acceptProjectId || null,
        destinationTeamId: null,
        priority,
        reason: reason.trim() || null,
        duplicateOfId: null,
      };
    } else if (kind === 'decline') {
      if (!reason.trim()) return fail('Add a reason for declining this request.');
      body = {
        expectedVersion: request.version,
        decision: 'decline',
        assigneeId: null,
        projectId: null,
        destinationTeamId: null,
        priority: null,
        reason: reason.trim(),
        duplicateOfId: null,
      };
    } else if (kind === 'duplicate') {
      if (!duplicateOfId.trim()) return fail('Enter the existing work item ID.');
      body = {
        expectedVersion: request.version,
        decision: 'duplicate',
        assigneeId: null,
        projectId: null,
        destinationTeamId: null,
        priority: null,
        reason: reason.trim() || null,
        duplicateOfId: duplicateOfId.trim(),
      };
    } else {
      if (!reason.trim()) return fail('Add a reason for moving this request.');
      if (!rerouteProjectId && !rerouteTeamId) return fail('Choose a destination team or project.');
      if (rerouteProjectId === (request.projectId ?? '') && rerouteTeamId === (request.destinationTeamId ?? '')) {
        return fail('Choose a different team or project.');
      }
      body = {
        expectedVersion: request.version,
        decision: 'reroute',
        assigneeId: null,
        projectId: rerouteProjectId || null,
        destinationTeamId: rerouteTeamId || null,
        priority: null,
        reason: reason.trim(),
        duplicateOfId: null,
      };
    }
    const signature = JSON.stringify({ op: 'triage', requestId: request.id, body });
    void action.run({
      signature,
      execute: (idempotencyKey) => delivery.decideWorkRequest(request.id, body, { idempotencyKey }),
      onSuccess: (updated) => {
        setReason('');
        onUpdated(updated);
      },
      fallback: 'The request could not be triaged.',
    });
  };

  const error = localError || action.error;
  const submitLabel = kind === 'accept'
    ? 'Accept & create work'
    : kind === 'decline'
      ? 'Decline request'
      : kind === 'duplicate'
        ? 'Mark duplicate'
        : 'Move to team';

  return (
    <section aria-label="Triage decision" className="space-y-4">
      <div role="group" aria-label="Triage decision" className="flex flex-wrap gap-1.5">
        {ACTIONS.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={kind === item.id}
            onClick={() => {
              setKind(item.id);
              setLocalError('');
              action.clearError();
            }}
            className={`min-h-8 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-sm:min-h-11 ${
              kind === item.id
                ? 'bg-brand-soft text-brand-text'
                : 'text-fg-2 hover:bg-hover hover:text-foreground'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {kind === 'accept' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor={`triage-project-${request.id}`} className="block text-xs font-medium text-foreground">
              Project
            </label>
            <Select
              id={`triage-project-${request.id}`}
              value={acceptProjectId}
              onValueChange={setAcceptProjectId}
              options={acceptProjectOptions}
              aria-label="Project"
              className="w-full max-sm:min-h-11"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor={`triage-assignee-${request.id}`} className="block text-xs font-medium text-foreground">
              Assignee
            </label>
            <Select
              id={`triage-assignee-${request.id}`}
              value={effectiveAssigneeId}
              onValueChange={setAssigneeId}
              options={assigneeOptions}
              aria-label="Assignee"
              className="w-full max-sm:min-h-11"
              disabled={assigneeOptions.length === 0}
            />
            {directory.failed && (
              <p className="text-[11px] text-fg-3">
                People could not be loaded.{' '}
                <button type="button" className="underline" onClick={directory.retry}>Retry</button>
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <label htmlFor={`triage-priority-${request.id}`} className="block text-xs font-medium text-foreground">
              Priority
            </label>
            <Select
              id={`triage-priority-${request.id}`}
              value={priority}
              onValueChange={(next) => setPriority(normalizePriority(next))}
              options={[...PRIORITY_OPTIONS]}
              aria-label="Priority"
              className="w-full max-sm:min-h-11"
            />
          </div>
        </div>
      )}

      {kind === 'duplicate' && (
        <div className="space-y-1.5">
          <label htmlFor={`triage-duplicate-${request.id}`} className="block text-xs font-medium text-foreground">
            Existing work item ID
          </label>
          <input
            id={`triage-duplicate-${request.id}`}
            type="text"
            value={duplicateOfId}
            onChange={(e) => setDuplicateOfId(e.target.value)}
            placeholder="Paste an accessible work item ID"
            className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10 max-sm:min-h-11"
          />
        </div>
      )}

      {kind === 'reroute' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor={`triage-reroute-project-${request.id}`} className="block text-xs font-medium text-foreground">
              Destination project
            </label>
            <Select
              id={`triage-reroute-project-${request.id}`}
              value={rerouteProjectId}
              onValueChange={setRerouteProjectId}
              options={rerouteProjectOptions}
              aria-label="Destination project"
              className="w-full max-sm:min-h-11"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor={`triage-reroute-team-${request.id}`} className="block text-xs font-medium text-foreground">
              Destination team
            </label>
            <Select
              id={`triage-reroute-team-${request.id}`}
              value={rerouteTeamId}
              onValueChange={setRerouteTeamId}
              options={rerouteTeamOptions}
              aria-label="Destination team"
              className="w-full max-sm:min-h-11"
            />
          </div>
        </div>
      )}

      {kind === 'decline' && (
        <div className="space-y-1.5">
          <label htmlFor={`triage-decline-${request.id}`} className="block text-xs font-medium text-foreground">
            Reason for declining
          </label>
          <textarea
            id={`triage-decline-${request.id}`}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={2}
            className="w-full resize-none rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10"
          />
        </div>
      )}

      {kind === 'reroute' && (
        <div className="space-y-1.5">
          <label htmlFor={`triage-move-${request.id}`} className="block text-xs font-medium text-foreground">
            Reason for moving
          </label>
          <textarea
            id={`triage-move-${request.id}`}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={2}
            className="w-full resize-none rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10"
          />
        </div>
      )}

      {(kind === 'accept' || kind === 'duplicate') && (
        <div className="space-y-1.5">
          <label htmlFor={`triage-note-${request.id}`} className="block text-xs font-medium text-foreground">
            Note (optional)
          </label>
          <input
            id={`triage-note-${request.id}`}
            type="text"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={kind === 'duplicate' ? 'Optional context' : 'Accepted for sprint'}
            className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10 max-sm:min-h-11"
          />
        </div>
      )}

      {error && (
        <Alert>{error}</Alert>
      )}
      <div className="flex justify-end">
        <Button
          type="button"
          size="sm"
          onClick={submit}
          disabled={action.pending || (kind === 'accept' && !effectiveAssigneeId)}
          className="max-sm:min-h-11"
        >
          {action.pending ? 'Saving…' : submitLabel}
        </Button>
      </div>
    </section>
  );
};
