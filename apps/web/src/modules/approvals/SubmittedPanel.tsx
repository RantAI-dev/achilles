import React, { useState } from 'react';
import { CircleAlert } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { useRequests } from './useRequests';
import type { RequestView } from './requestsTypes';
import { RequestOutcome } from './RequestOutcome';

export const SubmittedPanel: React.FC<{ request: RequestView }> = ({ request }) => {
  const { ops, getUser } = useRequests();
  const [title, setTitle] = useState(request.title);
  const [summary, setSummary] = useState(request.summary);
  const [amount, setAmount] = useState(request.amount ?? '');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const needsRevision =
    request.decision === 'changes_requested' || request.decision === 'needs_info';

  const submitRevision = (e: React.FormEvent) => {
    e.preventDefault();
    if (!note.trim()) {
      setError('Add a revision note for the reviewer.');
      return;
    }
    const result = ops.reviseRequest(
      request.id,
      { title, summary, amount },
      note
    );
    if (!result.ok) {
      setError(result.error ?? 'The revision could not be submitted.');
      return;
    }
    setError('');
    setNote('');
  };

  const amountLabel = request.service === 'leave' ? 'Dates / duration (optional)' : 'Amount / scope (optional)';

  return (
    <div className="space-y-5">
      {needsRevision && (
        <section aria-label="Revision" className="space-y-3">
          {request.canRevise ? (
            <form onSubmit={submitRevision} className="space-y-3">
              <div className="space-y-1.5">
                <label htmlFor={`revise-title-${request.id}`} className="block text-xs font-medium text-foreground">
                  Title
                </label>
                <input
                  id={`revise-title-${request.id}`}
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor={`revise-summary-${request.id}`} className="block text-xs font-medium text-foreground">
                  Details
                </label>
                <textarea
                  id={`revise-summary-${request.id}`}
                  value={summary}
                  onChange={(e) => setSummary(e.target.value)}
                  rows={3}
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10 resize-none"
                />
              </div>
              {(request.service === 'purchase' ||
                request.service === 'leave' ||
                request.service === 'access') && (
                <div className="space-y-1.5">
                  <label htmlFor={`revise-amount-${request.id}`} className="block text-xs font-medium text-foreground">
                    {amountLabel}
                  </label>
                  <input
                    id={`revise-amount-${request.id}`}
                    type="text"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10"
                  />
                </div>
              )}
              <div className="space-y-1.5">
                <label htmlFor={`revise-note-${request.id}`} className="block text-xs font-medium text-foreground">
                  Revision note
                </label>
                <input
                  id={`revise-note-${request.id}`}
                  type="text"
                  required
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="What changed?"
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10"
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
              <div className="flex justify-end">
                <Button type="submit" size="sm">
                  Resubmit revision
                </Button>
              </div>
            </form>
          ) : (
            <p className="text-sm text-fg-2">
              Waiting for {getUser(request.reporterId).name} to revise and resubmit.
            </p>
          )}
        </section>
      )}
      <RequestOutcome request={request} />
    </div>
  );
};
