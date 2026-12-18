import React, { useState } from 'react';
import { ArrowUpRight, CircleAlert, RefreshCw } from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { Button } from '../../components/ui/button';
import { useRequests } from './useRequests';
import type { RequestView } from './requestsTypes';
import { RequestStatusBadges } from './requestVisuals';

const reasonLabel = (view: RequestView): string => {
  if (view.decision === 'changes_requested') return 'Changes requested';
  if (view.decision === 'needs_info') return 'Revision requested';
  if (view.decision === 'duplicate') return 'Note';
  return 'Reason';
};

export const RequestOutcome: React.FC<{
  request: RequestView;
  showWorkLink?: boolean;
}> = ({ request, showWorkLink = true }) => {
  const { navigateToEntity } = useAchilles();
  const { ops } = useRequests();
  const [error, setError] = useState('');
  const task = request.resultTask;
  const duplicateTask = request.duplicateTask;
  const label = reasonLabel(request);
  const canShowRestrictedResult =
    request.resultItemId &&
    !request.resultTaskAccessible &&
    (request.decision === 'accepted' || request.decision === 'approved');
  const canShowRestrictedDuplicate =
    request.decision === 'duplicate' &&
    request.duplicateOfId &&
    !request.duplicateTaskAccessible;

  return (
    <section aria-label="Request status" className="space-y-3">
      <RequestStatusBadges view={request} />
      {request.reason && (
        <p className="rounded-md bg-muted/40 px-3 py-2 text-sm leading-relaxed text-fg-2">
          <span className="font-medium text-foreground">{label}:</span>{' '}
          {request.reason}
        </p>
      )}
      {request.service === 'leave' && request.decision === 'approved' && (
        <p className="text-sm text-fg-2">
          Resolved on approval. No work item or delivery task was created.
        </p>
      )}
      {request.service === 'feedback' && request.decision === 'routed' && (
        <p className="text-sm text-fg-2">
          Evidence recorded for {request.productLabel ?? 'Product'} Discovery. No work item was
          created and no delivery is promised.
        </p>
      )}
      {request.fulfillment.required && request.decision === 'approved' && (
        <div className="space-y-2">
          {request.fulfillment.status === 'pending' && (
            <p className="text-sm text-fg-2">
              Approved and waiting on {request.fulfillment.destinationLabel} to pick up
              fulfillment.
              {request.fulfillment.error ? ` ${request.fulfillment.error}` : ''}
            </p>
          )}
          {request.fulfillment.status === 'in_progress' && (
            <p className="text-sm text-fg-2">
              {request.fulfillment.destinationLabel} has one fulfillment task in progress.
            </p>
          )}
          {request.fulfillment.status === 'resolved' && (
            <p className="text-sm text-fg-2">
              Fulfillment confirmed by {request.fulfillment.destinationLabel}. Resolved.
            </p>
          )}
          {request.canRetryFulfillment && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const result = ops.retryFulfillment(request.id);
                setError(result.ok ? '' : result.error ?? 'Fulfillment could not start yet.');
              }}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Retry fulfillment
            </Button>
          )}
          {request.canConfirmFulfillment && task && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const result = ops.confirmFulfillment(request.id);
                setError(result.ok ? '' : result.error ?? 'Fulfillment could not be confirmed.');
              }}
            >
              Confirm fulfillment
            </Button>
          )}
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
      {showWorkLink && task && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3.5 py-2.5">
          <div className="min-w-0">
            <p className="text-xs text-fg-3">
              {request.fulfillment.required ? 'Fulfillment task' : 'Resulting work'}
            </p>
            <p className="truncate text-sm font-medium text-foreground">
              {task.key ? `${task.key} · ` : ''}
              {task.title}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => navigateToEntity('tasks', task.id)}
          >
            {request.fulfillment.required ? 'Open fulfillment task' : 'Open work item'}
            <ArrowUpRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}
      {showWorkLink && canShowRestrictedResult && (
        <p className="rounded-md bg-muted/40 px-3 py-2 text-xs text-fg-3">
          Accepted. The resulting work is in a workspace you don’t have access to.
        </p>
      )}
      {showWorkLink && duplicateTask && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3.5 py-2.5">
          <div className="min-w-0">
            <p className="text-xs text-fg-3">Duplicate of existing work</p>
            <p className="truncate text-sm font-medium text-foreground">
              {duplicateTask.key ? `${duplicateTask.key} · ` : ''}
              {duplicateTask.title}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => navigateToEntity('tasks', duplicateTask.id)}
          >
            Open work item
            <ArrowUpRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}
      {showWorkLink && canShowRestrictedDuplicate && (
        <p className="rounded-md bg-muted/40 px-3 py-2 text-xs text-fg-3">
          Marked duplicate of existing work you can’t access.
        </p>
      )}
      {request.decision === 'rejected' && request.approval?.decisionNote && !request.reason && (
        <p className="rounded-md bg-muted/40 px-3 py-2 text-sm text-fg-2">
          <span className="font-medium text-foreground">Decision note:</span>{' '}
          {request.approval.decisionNote}
        </p>
      )}
      {request.decision === 'approved' && request.approval?.decisionNote && !request.reason && (
        <p className="text-xs text-fg-3">{request.approval.decisionNote}</p>
      )}
    </section>
  );
};
