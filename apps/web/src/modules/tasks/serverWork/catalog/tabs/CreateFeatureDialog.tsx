import { useMemo, useState } from 'react';
import { Button } from '../../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../../components/ui/dialog';
import { formatUserFacingError, isApiError } from '../../../../../api/errors';
import type { WorkProduct } from '../../../../../api/clients/work/contexts';
import type { FeatureDetail, FeatureSummary, ProductArea } from '../client';
import { useCatalogApi, useIdempotencyKey } from '../data';
import { useDirectoryIdentity } from '../../contexts/identity';
import {
  Field,
  InlineAlert,
  STAGE_LABEL,
  dialogContentClass,
  inputClass,
  selectClass,
  textareaClass,
} from '../ui';

export function CreateFeatureDialog({
  product,
  areas,
  features,
  initialAreaId,
  parent,
  onClose,
  onCreated,
}: {
  product: WorkProduct;
  areas: readonly ProductArea[];
  features: readonly FeatureSummary[];
  initialAreaId?: string;
  parent?: { id: string; areaId: string; name: string };
  onClose: () => void;
  onCreated: (feature: FeatureDetail) => void;
}) {
  const { catalog, invalidate } = useCatalogApi();
  const { currentUser, users, activeUsers } = useDirectoryIdentity();
  const keys = useIdempotencyKey();
  const activeAreas = areas.filter((area) => !area.isArchived);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [areaId, setAreaId] = useState(
    parent?.areaId ?? initialAreaId ?? activeAreas[0]?.id ?? '',
  );
  const [parentId, setParentId] = useState(parent?.id ?? '');
  const [ownerId, setOwnerId] = useState(
    product.ownerId || currentUser.id,
  );
  const [stage, setStage] = useState('planned');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const ownerOptions = useMemo(() => {
    if (users.some((user) => user.id === ownerId)) return activeUsers;
    const fallback = users.find((user) => user.id === product.ownerId);
    return fallback ? [fallback, ...activeUsers.filter((user) => user.id !== fallback.id)] : activeUsers;
  }, [users, activeUsers, ownerId, product.ownerId]);

  const parentOptions = useMemo(
    () =>
      features
        .filter((feature) => !feature.parentId && feature.areaId === areaId && feature.stage !== 'retired')
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name)),
    [features, areaId],
  );

  const changeArea = (nextAreaId: string) => {
    setAreaId(nextAreaId);
    if (parentId && !features.some((feature) => feature.id === parentId && feature.areaId === nextAreaId)) {
      setParentId('');
    }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Enter a feature name.');
      return;
    }
    if (!areaId) {
      setError('Choose an area.');
      return;
    }
    setError(null);
    const body = {
      name: trimmed,
      description: description.trim(),
      areaId,
      parentId: parentId || null,
      ownerId,
      stage,
    };
    setPending(true);
    try {
      const created = await catalog.createFeature(product.id, body, keys.keyFor(body));
      keys.reset();
      void invalidate();
      onCreated(created);
    } catch (err) {
      setError(
        isApiError(err, 'conflict')
          ? 'A feature with this name already exists in the same group, or the parent is outside this area.'
          : formatUserFacingError(err, 'The feature could not be created. Try again.'),
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        title={parent ? `New subfeature in ${parent.name}` : 'New feature'}
        description="Subfeatures stay in the same area as their parent. Third-level features are not allowed."
        className={dialogContentClass}
      >
        <form aria-label={parent ? `New subfeature in ${parent.name}` : 'New feature'} onSubmit={submit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            <Field label="Feature name" htmlFor="new-feature-name">
              <input id="new-feature-name" value={name} disabled={pending} maxLength={120} onChange={(e) => setName(e.target.value)} className={inputClass} />
            </Field>
            <Field label="Description" htmlFor="new-feature-description">
              <textarea id="new-feature-description" value={description} disabled={pending} onChange={(e) => setDescription(e.target.value)} className={textareaClass} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Area" htmlFor="new-feature-area" hint={parent ? 'Subfeatures stay in the parent area.' : undefined}>
                <select
                  id="new-feature-area"
                  value={areaId}
                  disabled={pending || Boolean(parent)}
                  onChange={(e) => changeArea(e.target.value)}
                  className={selectClass}
                >
                  <option value="">Choose an area</option>
                  {activeAreas.map((area) => (
                    <option key={area.id} value={area.id}>{area.name}</option>
                  ))}
                </select>
              </Field>
              <Field label="Owner" htmlFor="new-feature-owner">
                <select id="new-feature-owner" value={ownerId} disabled={pending} onChange={(e) => setOwnerId(e.target.value)} className={selectClass}>
                  {ownerOptions.map((user) => (
                    <option key={user.id} value={user.id}>{user.name}</option>
                  ))}
                </select>
              </Field>
              {!parent && (
                <Field label="Parent feature" htmlFor="new-feature-parent" hint="Optional. Parent must be in the same area.">
                  <select id="new-feature-parent" value={parentId} disabled={pending} onChange={(e) => setParentId(e.target.value)} className={selectClass}>
                    <option value="">Top level</option>
                    {parentOptions.map((feature) => (
                      <option key={feature.id} value={feature.id}>{feature.name}</option>
                    ))}
                  </select>
                </Field>
              )}
              <Field label="Stage" htmlFor="new-feature-stage">
                <select id="new-feature-stage" value={stage} disabled={pending} onChange={(e) => setStage(e.target.value)} className={selectClass}>
                  <option value="planned">{STAGE_LABEL.planned}</option>
                  <option value="beta">{STAGE_LABEL.beta}</option>
                  <option value="live">{STAGE_LABEL.live}</option>
                </select>
              </Field>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={pending}>
              {pending ? 'Creating…' : 'Create feature'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
