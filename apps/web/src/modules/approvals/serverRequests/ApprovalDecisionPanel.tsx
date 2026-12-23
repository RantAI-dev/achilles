import React, { useMemo, useState } from 'react';
import { Lock } from 'lucide-react';
import type { DecideServiceRequest, RequestStep, WorkRequest } from '../../../api/clients/work/delivery';
import type { DirectoryEntryResponse } from '../../../api/clients/contacts';
import { Button } from '../../../components/ui/button';
import { Select, type SelectOption } from '../../../components/ui/select';
import { useRequestAction } from './useRequestAction';
import { useRequestClients } from './data';
import { Alert, personName, teamName } from './shared';
import { stepAuthorityLabel } from './model';
import {
  actionableSteps,
  currentPendingSteps,
  matchesStepAuthority,
  type ActorInfo,
  type RequestContextData,
} from './permissions';

export const ApprovalDecisionPanel: React.FC<{
  request: WorkRequest;
  actor: ActorInfo;
  people: Map<string, DirectoryEntryResponse>;
  contexts: RequestContextData;
  onUpdated: (request: WorkRequest) => void;
}> = ({ request, actor, people, contexts, onUpdated }) => {
  const { delivery } = useRequestClients();
  const action = useRequestAction();
  const [stepChoice, setStepChoice] = useState('');
  const [note, setNote] = useState('');
  const [localError, setLocalError] = useState('');

  const actionable = useMemo(
    () => actionableSteps(actor, request, contexts),
    [actor, request, contexts],
  );
  const pending = currentPendingSteps(request);

  if (request.decisionStatus !== 'pending' || pending.length === 0) return null;

  if (actionable.length === 0) {
    const selfBlocked = request.reporterId === actor.id &&
      pending.some((step) => matchesStepAuthority(actor, request, step, contexts));
    const waitingStep = pending[0];
    const waiting = waitingStep.approverId
      ? personName(waitingStep.approverId, people, actor)
      : waitingStep.teamId
        ? `the ${teamName(waitingStep.teamId, contexts.teams)} team lead`
        : 'an authorized reviewer';
    return (
      <section aria-label="Approval decision" className="space-y-3">
        {selfBlocked ? (
          <p className="flex items-center gap-2 rounded-lg border border-border bg-muted/25 px-3.5 py-3 text-xs text-fg-2">
            <Lock className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
            Self-approval is disabled for this request.
          </p>
        ) : (
          <p className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/25 px-3.5 py-3 text-xs text-fg-2">
            <span className="flex min-w-0 items-center gap-2">
              <Lock className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
              Waiting for {waiting} to review.
            </span>
            <span className="shrink-0 rounded-md border border-border bg-card px-2 py-0.5 font-medium text-fg-3">Read-only</span>
          </p>
        )}
        {action.error && <Alert>{action.error}</Alert>}
      </section>
    );
  }

  const activeStep: RequestStep = actionable.find((step) => step.id === stepChoice) ?? actionable[0];
  const stepOptions: SelectOption[] = actionable.map((step) => ({
    value: step.id,
    label: `${step.name} · ${step.approverId ? personName(step.approverId, people, actor) : stepAuthorityLabel(step)}`,
  }));

  const decide = (decision: 'approve' | 'decline' | 'request_changes') => {
    action.clearError();
    setLocalError('');
    const reason = note.trim();
    if (decision !== 'approve' && !reason) {
      setLocalError(decision === 'decline' ? 'Add a reason for declining.' : 'Add a reason for requesting changes.');
      return;
    }
    const body: DecideServiceRequest = {
      stepId: activeStep.id,
      expectedVersion: request.version,
      decision,
      reason: reason || null,
    };
    const signature = JSON.stringify({ op: 'decide', requestId: request.id, body });
    void action.run({
      signature,
      execute: (idempotencyKey) => delivery.decideRequest(request.id, body, { idempotencyKey }),
      onSuccess: (updated) => {
        setNote('');
        onUpdated(updated);
      },
      fallback: 'The decision could not be recorded.',
    });
  };

  const error = localError || action.error;
  return (
    <section aria-label="Approval decision" className="space-y-3">
      {actionable.length > 1 && (
        <div className="space-y-1.5">
          <label htmlFor={`approval-step-${request.id}`} className="block text-xs font-medium text-foreground">
            Approval step
          </label>
          <Select
            id={`approval-step-${request.id}`}
            value={activeStep.id}
            onValueChange={setStepChoice}
            options={stepOptions}
            aria-label="Approval step"
            className="w-full max-sm:min-h-11"
          />
        </div>
      )}
      <div className="text-xs text-fg-3">
        Deciding as {personName(actor.id, people, actor)} · {activeStep.name} · {stepAuthorityLabel(activeStep)}
      </div>
      <div className="space-y-1.5">
        <label htmlFor={`approval-note-${request.id}`} className="block text-xs font-medium text-foreground">
          Decision note
        </label>
        <textarea
          id={`approval-note-${request.id}`}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={2}
          placeholder="Add context for the requester (required to request changes or decline)"
          className="w-full resize-none rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10"
        />
      </div>
      {error && <Alert>{error}</Alert>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={action.pending}
          onClick={() => decide('decline')}
          className="max-sm:min-h-11 hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400"
        >
          Decline request
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={action.pending}
          onClick={() => decide('request_changes')}
          className="max-sm:min-h-11"
        >
          Request changes
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={action.pending}
          onClick={() => decide('approve')}
          className="max-sm:min-h-11"
        >
          Approve request
        </Button>
      </div>
    </section>
  );
};
