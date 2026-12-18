import React, { useState } from 'react';
import { Lock } from 'lucide-react';
import type { DirectoryEntryResponse } from '../../../api/clients/contacts';
import type { ResubmitRequest, WorkRequest } from '../../../api/clients/work/delivery';
import { Button } from '../../../components/ui/button';
import { useRequestAction } from './useRequestAction';
import { useRequestClients } from './data';
import { Alert, personName } from './shared';
import { answerObject, answerText, revisionField } from './model';
import type { ActorInfo } from './permissions';

export const ResubmitPanel: React.FC<{
  request: WorkRequest;
  actor: ActorInfo;
  people: Map<string, DirectoryEntryResponse>;
  onUpdated: (request: WorkRequest) => void;
}> = ({ request, actor, people, onUpdated }) => {
  const { delivery } = useRequestClients();
  const action = useRequestAction();
  const field = revisionField(request.serviceId);
  const originalAnswers = answerObject(request.answers);
  const [answerValue, setAnswerValue] = useState(field ? answerText(originalAnswers, field.key) : '');
  const [note, setNote] = useState('');
  const [localError, setLocalError] = useState('');

  if (request.decisionStatus !== 'changes_requested') return null;

  if (request.reporterId !== actor.id) {
    return (
      <section aria-label="Revision">
        <p className="flex items-start gap-2 rounded-lg border border-border bg-muted/25 px-3.5 py-3 text-xs leading-relaxed text-fg-2">
          <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
          Waiting for {personName(request.reporterId, people, actor)} to revise and resubmit.
        </p>
      </section>
    );
  }

  const submit = () => {
    action.clearError();
    setLocalError('');
    if (!note.trim()) {
      setLocalError('Add a revision note for the reviewer.');
      return;
    }
    const answers = field
      ? { ...originalAnswers, [field.key]: answerValue.trim() }
      : originalAnswers;
    const body: ResubmitRequest = {
      expectedVersion: request.version,
      revisionNote: note.trim(),
      answers,
    };
    const signature = JSON.stringify({ op: 'resubmit', requestId: request.id, body });
    void action.run({
      signature,
      execute: (idempotencyKey) => delivery.resubmitRequest(request.id, body, { idempotencyKey }),
      onSuccess: (updated) => {
        setNote('');
        onUpdated(updated);
      },
      fallback: 'The revision could not be submitted.',
    });
  };

  const error = localError || action.error;
  return (
    <section aria-label="Revision" className="space-y-3">
      <div>
        <h3 className="text-[13px] font-semibold text-foreground">Revise and resubmit</h3>
        <p className="mt-0.5 text-xs text-fg-3">
          Title and details stay as submitted. Update the requested details and add a note; earlier revisions stay in history.
        </p>
      </div>
      {field && (
        <div className="space-y-1.5">
          <label htmlFor={`revise-${field.key}-${request.id}`} className="block text-xs font-medium text-foreground">
            {field.label}
          </label>
          <input
            id={`revise-${field.key}-${request.id}`}
            type="text"
            value={answerValue}
            onChange={(e) => setAnswerValue(e.target.value)}
            placeholder={field.placeholder}
            className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10 max-sm:min-h-11"
          />
        </div>
      )}
      <div className="space-y-1.5">
        <label htmlFor={`revision-note-${request.id}`} className="block text-xs font-medium text-foreground">
          Revision note
        </label>
        <input
          id={`revision-note-${request.id}`}
          type="text"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="What changed?"
          className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-fg-3 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10 max-sm:min-h-11"
        />
      </div>
      {error && <Alert>{error}</Alert>}
      <div className="flex justify-end">
        <Button type="button" size="sm" onClick={submit} disabled={action.pending} className="max-sm:min-h-11">
          {action.pending ? 'Submitting…' : 'Resubmit revision'}
        </Button>
      </div>
    </section>
  );
};
