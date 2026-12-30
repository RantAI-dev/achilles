import { useEffect, useRef, useState } from 'react';
import { Button } from '../../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../../components/ui/dialog';
import { formatUserFacingError, isApiError } from '../../../../../api/errors';
import { randomUuid } from '../../../../../lib/randomUuid';
import type { ProductArea } from '../client';
import { collectWorkPages } from '../../pages';
import { useCatalogApi, useIdempotencyKey } from '../data';
import {
  Field,
  InlineAlert,
  dialogContentClass,
  inputClass,
  selectClass,
  textareaClass,
} from '../ui';

export function AreaDialog({
  productId,
  areas,
  editing,
  onClose,
}: {
  productId: string;
  areas: readonly ProductArea[];
  editing?: ProductArea;
  onClose: () => void;
}) {
  const { catalog, invalidate } = useCatalogApi();
  const [name, setName] = useState(editing?.name ?? '');
  const [description, setDescription] = useState(editing?.description ?? '');
  const [version, setVersion] = useState(editing?.version ?? 0);
  const [targetAreaId, setTargetAreaId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const createKeys = useIdempotencyKey();
  const mergeKey = useRef(randomUuid());
  const mergeKeyBody = useRef<string | null>(null);

  useEffect(() => {
    setName(editing?.name ?? '');
    setDescription(editing?.description ?? '');
    setVersion(editing?.version ?? 0);
    setTargetAreaId('');
    setError(null);
    setStatus(null);
  }, [editing?.id]); // Held from opening: a later read was not reviewed.

  const mergeTargets = areas.filter((area) => area.id !== editing?.id && !area.isArchived);

  // After a refusal the next try names the latest version; what was typed stays.
  const takeLatest = async () => {
    try {
      const latest = await collectWorkPages<ProductArea>((cursor) => catalog.listAreas(productId, { cursor }));
      const found = latest.find((area) => area.id === editing?.id);
      if (found) setVersion(found.version);
    } catch {
      // The old version stays: the next try is refused and reads again.
    }
    void invalidate();
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Enter an area name.');
      return;
    }
    setError(null);
    setPending(true);
    try {
      if (editing) {
        const updated = await catalog.updateArea(editing.id, {
          expectedVersion: version,
          name: trimmed,
          description: description.trim(),
        });
        setVersion(updated.version);
        void invalidate();
        setStatus('Area saved.');
      } else {
        const body = { name: trimmed, description: description.trim() };
        await catalog.createArea(productId, body, createKeys.keyFor(body));
        createKeys.reset();
        void invalidate();
        onClose();
      }
    } catch (err) {
      setError(
        isApiError(err, 'conflict')
          ? 'This area changed or the name already exists. Review your changes and save again.'
          : formatUserFacingError(err, 'The area could not be saved. Try again.'),
      );
      if (isApiError(err, 'conflict')) await takeLatest();
    } finally {
      setPending(false);
    }
  };

  const remove = async () => {
    if (!editing || pending) return;
    setError(null);
    setPending(true);
    try {
      await catalog.deleteArea(editing.id, version);
      void invalidate();
      onClose();
    } catch (err) {
      setError(
        isApiError(err, 'conflict')
          ? 'Only an empty non-default area can be removed. Move or retire its features first.'
          : formatUserFacingError(err, 'The area could not be removed. Try again.'),
      );
      if (isApiError(err, 'conflict')) await takeLatest();
    } finally {
      setPending(false);
    }
  };

  const merge = async () => {
    if (!editing || pending || !targetAreaId) return;
    const body = { expectedVersion: version, targetAreaId };
    const signature = JSON.stringify(body);
    if (mergeKeyBody.current !== signature) {
      mergeKey.current = randomUuid();
      mergeKeyBody.current = signature;
    }
    setError(null);
    setPending(true);
    try {
      await catalog.mergeArea(editing.id, body, mergeKey.current);
      mergeKeyBody.current = null;
      void invalidate();
      onClose();
    } catch (err) {
      setError(
        isApiError(err, 'conflict')
          ? 'The area changed or features have conflicting names in the target area.'
          : formatUserFacingError(err, 'The area could not be merged. Try again.'),
      );
      if (isApiError(err, 'conflict')) await takeLatest();
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        title={editing ? 'Edit area' : 'New area'}
        description={editing ? 'Rename, merge or remove an empty area.' : 'Group features inside this product.'}
        className={dialogContentClass}
      >
        <form aria-label={editing ? 'Edit area' : 'New area'} onSubmit={save} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            {status && <p role="status" className="text-xs text-fg-2">{status}</p>}
            <Field label="Area name" htmlFor="area-name">
              <input id="area-name" value={name} disabled={pending} onChange={(e) => setName(e.target.value)} className={inputClass} />
            </Field>
            <Field label="Description" htmlFor="area-description">
              <textarea id="area-description" value={description} disabled={pending} onChange={(e) => setDescription(e.target.value)} className={textareaClass} />
            </Field>
            {editing && (
              <div className="space-y-3 rounded-md border border-border p-3">
                <p className="text-xs text-fg-2">
                  {editing.isDefault
                    ? 'The default area cannot be deleted or merged.'
                    : 'Deleting archives an empty area. Merging moves all its features to the target.'}
                </p>
                {!editing.isDefault && (
                  <>
                    <Field label="Merge into" htmlFor="area-merge-target">
                      <select
                        id="area-merge-target"
                        value={targetAreaId}
                        disabled={pending || editing.isArchived}
                        onChange={(e) => setTargetAreaId(e.target.value)}
                        className={selectClass}
                      >
                        <option value="">Choose a target area</option>
                        {mergeTargets.map((area) => (
                          <option key={area.id} value={area.id}>{area.name}</option>
                        ))}
                      </select>
                    </Field>
                    <div className="flex flex-wrap gap-2">
                      <Button type="button" variant="outline" size="sm" disabled={pending || !targetAreaId || editing.isArchived} onClick={() => void merge()}>
                        Merge area
                      </Button>
                      <Button type="button" variant="ghost" size="sm" disabled={pending || editing.isArchived} onClick={() => void remove()}>
                        Delete area
                      </Button>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={pending}>
              {pending ? 'Saving…' : editing ? 'Save area' : 'Create area'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
