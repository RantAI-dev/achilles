import React, { useMemo, useState } from 'react';
import { Lock } from 'lucide-react';
import type { FulfillRequest, ResolveRequest, WorkRequest } from '../../../api/clients/work/delivery';
import type { WorkProject, WorkTeamSummary } from '../../../api/clients/work/contexts';
import { Button } from '../../../components/ui/button';
import { Select, type SelectOption } from '../../../components/ui/select';
import { useRequestAction } from './useRequestAction';
import { useRequestClients, type RequestDirectoryState } from './data';
import { Alert, InfoNotice } from './shared';
import { hasFulfillmentTask, humanize, normalizePriority, PRIORITY_OPTIONS } from './model';
import type { ActorInfo } from './permissions';

export const FulfillmentPanel: React.FC<{
  request: WorkRequest;
  actor: ActorInfo;
  canFulfill: boolean;
  directory: RequestDirectoryState;
  projects: readonly WorkProject[];
  teams: readonly WorkTeamSummary[];
  onUpdated: (request: WorkRequest) => void;
}> = ({ request, actor, canFulfill, directory, projects, teams, onUpdated }) => {
  const { delivery } = useRequestClients();
  const action = useRequestAction();
  const [assigneeId, setAssigneeId] = useState(actor.id);
  const [projectId, setProjectId] = useState(request.projectId ?? '');
  const [teamId, setTeamId] = useState(request.destinationTeamId ?? '');
  const [priority, setPriority] = useState(normalizePriority(request.priority));
  const [note, setNote] = useState('');
  const [localError, setLocalError] = useState('');

  const visibleProjects = useMemo(
    () => projects.filter((project) => project.state !== 'archived'),
    [projects],
  );
  const assigneeOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = [];
    const seen = new Set<string>();
    for (const entry of directory.entries) {
      if (entry.role === 'guest' || seen.has(entry.id)) continue;
      seen.add(entry.id);
      options.push({ value: entry.id, label: entry.displayName });
    }
    if (!actor.isGuest && !seen.has(actor.id)) options.push({ value: actor.id, label: actor.name });
    return options;
  }, [actor, directory.entries]);
  const effectiveAssigneeId = assigneeOptions.some((option) => option.value === assigneeId)
    ? assigneeId
    : (assigneeOptions[0]?.value ?? actor.id);

  const projectOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = [];
    const seen = new Set<string>();
    if (!request.projectId) options.push({ value: '', label: 'No project' });
    if (request.projectId && !visibleProjects.some((project) => project.id === request.projectId)) {
      options.push({ value: request.projectId, label: 'Current project' });
      seen.add(request.projectId);
    }
    for (const project of visibleProjects) {
      if (seen.has(project.id)) continue;
      seen.add(project.id);
      options.push({ value: project.id, label: project.name });
    }
    return options;
  }, [request.projectId, visibleProjects]);

  const teamOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = [];
    const seen = new Set<string>();
    if (!request.destinationTeamId) options.push({ value: '', label: 'No team' });
    if (request.destinationTeamId && !teams.some((team) => team.id === request.destinationTeamId)) {
      options.push({ value: request.destinationTeamId, label: 'Current team' });
      seen.add(request.destinationTeamId);
    }
    for (const team of teams) {
      if (seen.has(team.id)) continue;
      seen.add(team.id);
      options.push({ value: team.id, label: team.name });
    }
    return options;
  }, [request.destinationTeamId, teams]);

  if (!hasFulfillmentTask(request.serviceId) || request.decisionStatus !== 'approved') return null;

  const status = request.fulfillmentStatus;
  if (status === 'resolved') {
    return (
      <section aria-label="Fulfillment">
        <InfoNotice>Fulfillment confirmed. This request is resolved.</InfoNotice>
      </section>
    );
  }
  if (status === 'cancelled') {
    return (
      <section aria-label="Fulfillment">
        <InfoNotice>Fulfillment was cancelled because the request was declined.</InfoNotice>
      </section>
    );
  }
  if (status === 'halted') {
    return (
      <section aria-label="Fulfillment">
        <InfoNotice>Fulfillment was halted because the request needs changes or further approval.</InfoNotice>
      </section>
    );
  }
  if (status !== 'pending' && status !== 'in_progress') {
    return (
      <section aria-label="Fulfillment">
        <InfoNotice>Fulfillment status: {humanize(status)}. Refresh the request for the latest state.</InfoNotice>
      </section>
    );
  }

  if (!canFulfill) {
    return (
      <section aria-label="Fulfillment" className="space-y-3">
        <p className="flex items-center gap-2 rounded-lg border border-border bg-muted/25 px-3.5 py-3 text-xs text-fg-2">
          <Lock className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
          {status === 'pending'
            ? 'Waiting for an authorized reviewer to start fulfillment.'
            : 'Waiting for an authorized reviewer to confirm fulfillment.'}
        </p>
        {action.error && <Alert>{action.error}</Alert>}
      </section>
    );
  }

  const submitFulfill = () => {
    action.clearError();
    setLocalError('');
    if (status !== 'pending') return;
    if (!request.fulfillmentStepId) {
      setLocalError('Fulfillment cannot start because no fulfillment step is available.');
      return;
    }
    if (!effectiveAssigneeId) {
      setLocalError('Choose an assignee for the fulfillment task.');
      return;
    }
    const body: FulfillRequest = {
      fulfillmentStepId: request.fulfillmentStepId,
      assigneeId: effectiveAssigneeId,
      projectId: projectId || null,
      teamId: teamId || null,
      priority,
    };
    const signature = JSON.stringify({ op: 'fulfill', requestId: request.id, body });
    void action.run({
      signature,
      execute: (idempotencyKey) => delivery.fulfillRequest(request.id, body, { idempotencyKey }),
      onSuccess: (updated) => onUpdated(updated),
      fallback: 'Fulfillment could not be started.',
    });
  };

  const submitResolve = () => {
    action.clearError();
    setLocalError('');
    const body: ResolveRequest = {
      expectedVersion: request.version,
      note: note.trim() || null,
    };
    const signature = JSON.stringify({ op: 'resolve', requestId: request.id, body });
    void action.run({
      signature,
      execute: (idempotencyKey) => delivery.resolveRequest(request.id, body, { idempotencyKey }),
      onSuccess: (updated) => {
        setNote('');
        onUpdated(updated);
      },
      fallback: 'The request could not be resolved.',
    });
  };

  const error = localError || action.error;

  if (status === 'in_progress') {
    return (
      <section aria-label="Fulfillment" className="space-y-3">
        <div>
          <h3 className="text-[13px] font-semibold text-foreground">Confirm fulfillment</h3>
          <p className="mt-0.5 text-xs text-fg-3">
            Resolve the request after the fulfillment task is complete.
          </p>
        </div>
        <div className="space-y-1.5">
          <label htmlFor={`resolve-note-${request.id}`} className="block text-xs font-medium text-foreground">
            Resolution note (optional)
          </label>
          <input
            id={`resolve-note-${request.id}`}
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="e.g., Laptop delivered"
            className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10 max-sm:min-h-11"
          />
        </div>
        {error && <Alert>{error}</Alert>}
        <div className="flex justify-end">
          <Button type="button" size="sm" onClick={submitResolve} disabled={action.pending} className="max-sm:min-h-11">
            {action.pending ? 'Saving…' : 'Resolve request'}
          </Button>
        </div>
      </section>
    );
  }

  if (!request.fulfillmentStepId) {
    return (
      <section aria-label="Fulfillment" className="space-y-3">
        <InfoNotice>
          Fulfillment cannot start because no fulfillment step is available. Refresh the request before retrying.
        </InfoNotice>
        {action.error && <Alert>{action.error}</Alert>}
      </section>
    );
  }

  return (
    <section aria-label="Fulfillment" className="space-y-3">
      <div>
        <h3 className="text-[13px] font-semibold text-foreground">
          {action.error ? 'Retry fulfillment' : 'Fulfill request'}
        </h3>
        <p className="mt-0.5 text-xs text-fg-3">
          Approved requests wait for a fulfillment task. Retrying uses the same fulfillment step, so no duplicate task is created.
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <label htmlFor={`fulfill-assignee-${request.id}`} className="block text-xs font-medium text-foreground">
            Assignee
          </label>
          <Select
            id={`fulfill-assignee-${request.id}`}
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
          <label htmlFor={`fulfill-priority-${request.id}`} className="block text-xs font-medium text-foreground">
            Priority
          </label>
          <Select
            id={`fulfill-priority-${request.id}`}
            value={priority}
            onValueChange={(next) => setPriority(normalizePriority(next))}
            options={[...PRIORITY_OPTIONS]}
            aria-label="Priority"
            className="w-full max-sm:min-h-11"
          />
        </div>
        <div className="space-y-1.5">
          <label htmlFor={`fulfill-project-${request.id}`} className="block text-xs font-medium text-foreground">
            Project
          </label>
          <Select
            id={`fulfill-project-${request.id}`}
            value={projectId}
            onValueChange={setProjectId}
            options={projectOptions}
            aria-label="Project"
            className="w-full max-sm:min-h-11"
          />
        </div>
        <div className="space-y-1.5">
          <label htmlFor={`fulfill-team-${request.id}`} className="block text-xs font-medium text-foreground">
            Team
          </label>
          <Select
            id={`fulfill-team-${request.id}`}
            value={teamId}
            onValueChange={setTeamId}
            options={teamOptions}
            aria-label="Team"
            className="w-full max-sm:min-h-11"
          />
        </div>
      </div>
      {error && <Alert>{error}</Alert>}
      <div className="flex justify-end">
        <Button type="button" size="sm" onClick={submitFulfill} disabled={action.pending} className="max-sm:min-h-11">
          {action.pending ? 'Saving…' : action.error ? 'Retry fulfillment' : 'Fulfill request'}
        </Button>
      </div>
    </section>
  );
};
