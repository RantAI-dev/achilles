import { useState } from 'react';
import { Button } from '../../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../../components/ui/dialog';
import { formatUserFacingError, isApiError } from '../../../../../api/errors';
import type { FeatureDecision } from '../client';
import { useCatalogApi, useIdempotencyKey } from '../data';
import { Field, InlineAlert, dialogContentClass, inputClass, selectClass, textareaClass } from '../ui';

export function AddDecisionDialog({
  featureId,
  decisions,
  onClose,
}: {
  featureId: string;
  decisions: readonly FeatureDecision[];
  onClose: () => void;
}) {
  const { catalog, invalidate } = useCatalogApi();
  const keys = useIdempotencyKey();
  const [title, setTitle] = useState('');
  const [reason, setReason] = useState('');
  const [supersedesId, setSupersedesId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    if (!title.trim() || !reason.trim()) {
      setError('Enter a decision title and reason.');
      return;
    }
    const body = {
      title: title.trim(),
      reason: reason.trim(),
      supersedesId: supersedesId || null,
    };
    setError(null);
    setPending(true);
    try {
      await catalog.addFeatureDecision(featureId, body, keys.keyFor(body));
      keys.reset();
      void invalidate();
      onClose();
    } catch (err) {
      setError(
        isApiError(err, 'conflict')
          ? 'This decision could not be recorded because its target changed. Reload and try again.'
          : formatUserFacingError(err, 'The decision could not be recorded. Try again.'),
      );
    } finally {
      setPending(false);
    }
  };

  const candidates = decisions.filter((decision) => !decision.isSuperseded);
  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        title="Record decision"
        description="Decision records keep the reason and can logically supersede an earlier decision."
        className={dialogContentClass}
      >
        <form aria-label="Record decision" onSubmit={submit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            <Field label="Decision title" htmlFor="decision-title">
              <input id="decision-title" value={title} disabled={pending} onChange={(e) => setTitle(e.target.value)} className={inputClass} />
            </Field>
            <Field label="Reason and trade-offs" htmlFor="decision-reason">
              <textarea id="decision-reason" value={reason} disabled={pending} onChange={(e) => setReason(e.target.value)} className={textareaClass} />
            </Field>
            <Field label="Supersedes" htmlFor="decision-supersedes" hint="Optional. Earlier decisions stay readable in history.">
              <select id="decision-supersedes" value={supersedesId} disabled={pending} onChange={(e) => setSupersedesId(e.target.value)} className={selectClass}>
                <option value="">No earlier decision</option>
                {candidates.map((decision) => (
                  <option key={decision.id} value={decision.id}>{decision.title}</option>
                ))}
              </select>
            </Field>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onClose}>Cancel</Button>
            <Button type="submit" size="sm" disabled={pending}>{pending ? 'Saving…' : 'Save decision'}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function AddDocumentDialog({
  featureId,
  onClose,
}: {
  featureId: string;
  onClose: () => void;
}) {
  const { catalog, invalidate } = useCatalogApi();
  const keys = useIdempotencyKey();
  const [sourceId, setSourceId] = useState('');
  const [title, setTitle] = useState('');
  const [revision, setRevision] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    if (!sourceId.trim()) {
      setError('Enter the specification source ID.');
      return;
    }
    const body = {
      sourceId: sourceId.trim(),
      ...(title.trim() ? { title: title.trim() } : {}),
      ...(revision.trim() ? { revision: revision.trim() } : {}),
    };
    setError(null);
    setPending(true);
    try {
      await catalog.addFeatureDocument(featureId, body, keys.keyFor(body));
      keys.reset();
      void invalidate();
      onClose();
    } catch (err) {
      setError(
        isApiError(err, 'conflict')
          ? 'This specification is already linked at that revision.'
          : formatUserFacingError(err, 'The specification could not be linked. Try again.'),
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        title="Add specification"
        description="Reference a document by stable source ID and optional revision. Its ACL stays in the source module."
        className={dialogContentClass}
      >
        <form aria-label="Add specification" onSubmit={submit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            <Field label="Document source ID" htmlFor="doc-source-id">
              <input id="doc-source-id" value={sourceId} disabled={pending} onChange={(e) => setSourceId(e.target.value)} className={inputClass} />
            </Field>
            <Field label="Title" htmlFor="doc-title">
              <input id="doc-title" value={title} disabled={pending} onChange={(e) => setTitle(e.target.value)} className={inputClass} />
            </Field>
            <Field label="Revision" htmlFor="doc-revision" hint="Optional immutable revision reference.">
              <input id="doc-revision" value={revision} disabled={pending} onChange={(e) => setRevision(e.target.value)} className={inputClass} />
            </Field>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onClose}>Cancel</Button>
            <Button type="submit" size="sm" disabled={pending}>{pending ? 'Linking…' : 'Link specification'}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
