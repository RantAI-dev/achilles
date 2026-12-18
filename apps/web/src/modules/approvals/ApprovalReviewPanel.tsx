import React, { useState } from 'react';
import { CircleAlert, Lock } from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { Button } from '../../components/ui/button';
import { useRequests } from './useRequests';
import type { RequestView } from './requestsTypes';
import { RequestOutcome } from './RequestOutcome';

export const ApprovalReviewPanel: React.FC<{ request: RequestView }> = ({
  request,
}) => {
  const { ops } = useRequests();
  const { currentUser, getUserById } = useAchilles();
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const approval = request.approval;
  if (!approval) return null;

  if (request.decision === 'changes_requested' || request.decision === 'needs_info') {
    return (
      <section aria-label="Approval status" className="space-y-2">
        <div className="rounded-md bg-muted/40 px-3.5 py-3 text-sm text-fg-2">
          <p className="font-medium text-foreground">Changes requested</p>
          <p className="mt-1 leading-relaxed">{request.reason}</p>
          <p className="mt-2 text-xs text-fg-3">
            {request.canRevise
              ? 'Revise and resubmit from Submitted.'
              : `Waiting for ${getUserById(approval.requesterId).name} to revise and resubmit.`}
          </p>
        </div>
      </section>
    );
  }

  if (approval.status !== 'pending') {
    return <RequestOutcome request={request} />;
  }

  if (!request.canDecide) {
    const waiting = request.currentApproverId
      ? getUserById(request.currentApproverId)
      : undefined;
    const isSelf =
      approval.requesterId === currentUser.id &&
      request.currentApproverId === currentUser.id;
    const role = waiting
      ? approval.chain.find((s) => s.state === 'current')?.roleLabel
      : undefined;
    return (
      <section
        aria-label="Approval status"
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/25 px-3.5 py-3 text-xs text-fg-2"
      >
        <span className="flex min-w-0 items-center gap-2">
          <Lock className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
          {isSelf
            ? 'Self-approval is disabled for this request.'
            : waiting
              ? `Waiting for ${waiting.name}${role ? ` (${role})` : ''} to review.`
              : 'Waiting for the current approver to review.'}
        </span>
        <span className="rounded-md border border-border bg-card px-2 py-0.5 font-medium text-fg-3">
          Read-only
        </span>
      </section>
    );
  }

  const decide = (decision: 'approve' | 'reject') => {
    const result = ops.decideApproval(request.id, decision, {
      reason: note.trim() || undefined,
    });
    if (!result.ok) {
      setError(result.error ?? 'The decision could not be recorded.');
      return;
    }
    setError('');
    setNote('');
  };

  const requestRevision = () => {
    const reason = note.trim();
    if (!reason) {
      setError('Add a reason for the change request.');
      return;
    }
    const result = ops.requestChanges(request.id, reason);
    if (!result.ok) {
      setError(result.error ?? 'The change request could not be recorded.');
      return;
    }
    setError('');
    setNote('');
  };

  return (
    <section aria-label="Approval decision" className="space-y-3">
      <div className="space-y-1.5">
        <label
          htmlFor={`approval-note-${request.id}`}
          className="block text-xs font-medium text-foreground"
        >
          Decision note
        </label>
        <textarea
          id={`approval-note-${request.id}`}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={2}
          placeholder="Add context for the requester (required to request changes)"
          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10 resize-none"
        />
      </div>
      {error && (
        <p
          role="alert"
          className="flex items-start gap-1.5 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
        >
          <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() => decide('reject')}
          className="hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400"
        >
          Reject
        </Button>
        <Button variant="outline" size="sm" onClick={requestRevision}>
          Request changes
        </Button>
        <Button size="sm" onClick={() => decide('approve')}>
          Approve request
        </Button>
      </div>
    </section>
  );
};
