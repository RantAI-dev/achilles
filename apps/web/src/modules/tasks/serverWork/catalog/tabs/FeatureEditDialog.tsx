import { useMemo, useState } from 'react';
import { Button } from '../../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../../components/ui/dialog';
import { formatUserFacingError, isApiError } from '../../../../../api/errors';
import type { FeatureDetail, FeatureSummary, ProductArea } from '../client';
import { useCatalogApi } from '../data';
import { useDirectoryIdentity } from '../../contexts/identity';
import {
  CheckboxRow,
  Field,
  InlineAlert,
  STAGE_LABEL,
  dialogContentClass,
  inputClass,
  selectClass,
  textareaClass,
} from '../ui';

const STAGES = ['planned', 'beta', 'live', 'deprecated', 'retired'] as const;

export function FeatureEditDialog({
  feature,
  areas,
  features,
  onClose,
  onSaved,
}: {
  feature: FeatureDetail;
  areas: readonly ProductArea[];
  features: readonly FeatureSummary[];
  onClose: () => void;
  onSaved: (feature: FeatureDetail) => void;
}) {
  const { catalog, invalidate } = useCatalogApi();
  const { users, activeUsers } = useDirectoryIdentity();
  const [name, setName] = useState(feature.name);
  const [description, setDescription] = useState(feature.description);
  const [areaId, setAreaId] = useState(feature.areaId);
  const [parentId, setParentId] = useState(feature.parentId ?? '');
  const [ownerId, setOwnerId] = useState(feature.ownerId);
  const [stage, setStage] = useState(feature.stage);
  const [stageReason, setStageReason] = useState(feature.stageReason);
  const [effectiveOn, setEffectiveOn] = useState(feature.effectiveOn ?? '');
  const [dependencyIds, setDependencyIds] = useState<string[]>([...feature.dependencyIds]);
  const [version, setVersion] = useState(feature.version);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const activeAreas = areas.filter((area) => !area.isArchived);
  const hasChildren = feature.subfeatureIds.length > 0;

  const ownerOptions = useMemo(() => {
    if (users.some((user) => user.id === ownerId)) return activeUsers;
    const current = users.find((user) => user.id === ownerId);
    return current ? [current, ...activeUsers.filter((user) => user.id !== current.id)] : activeUsers;
  }, [users, activeUsers, ownerId]);

  const parentOptions = useMemo(
    () =>
      features
        .filter(
          (entry) =>
            entry.id !== feature.id &&
            !entry.parentId &&
            entry.areaId === areaId &&
            entry.stage !== 'retired',
        )
        .sort((a, b) => a.name.localeCompare(b.name)),
    [features, feature.id, areaId],
  );

  const dependencyOptions = useMemo(() => {
    const known = new Map(features.map((entry) => [entry.id, entry]));
    const options = features
      .filter((entry) => entry.id !== feature.id)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry) => ({ id: entry.id, label: entry.name, known: true }));
    for (const id of feature.dependencyIds) {
      if (!known.has(id)) options.push({ id, label: 'Linked feature', known: false });
    }
    return options;
  }, [features, feature.id, feature.dependencyIds]);

  const changeArea = (nextAreaId: string) => {
    setAreaId(nextAreaId);
    if (parentId && !parentOptions.some((entry) => entry.id === parentId && entry.areaId === nextAreaId)) {
      setParentId('');
    }
  };

  const toggleDependency = (id: string, checked: boolean) =>
    setDependencyIds((prev) => (checked ? [...new Set([...prev, id])] : prev.filter((entry) => entry !== id)));

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('Enter a feature name.');
      return;
    }
    if (stage === 'deprecated' && feature.stage !== 'deprecated' && !stageReason.trim()) {
      setError('Deprecating a live feature requires a reason.');
      return;
    }
    if (stage === 'deprecated' && feature.stage === 'live' && !effectiveOn) {
      setError('Deprecating a live feature requires an effective date.');
      return;
    }
    const body: Record<string, unknown> = { expectedVersion: version };
    if (trimmedName !== feature.name) body.name = trimmedName;
    if (description.trim() !== feature.description) body.description = description.trim();
    if (areaId !== feature.areaId) body.areaId = areaId;
    if ((parentId || null) !== (feature.parentId ?? null)) body.parentId = parentId || null;
    if (ownerId !== feature.ownerId) body.ownerId = ownerId;
    if (stage !== feature.stage) {
      body.stage = stage;
      if (stageReason.trim() !== feature.stageReason) body.stageReason = stageReason.trim();
      if (effectiveOn !== (feature.effectiveOn ?? '')) body.effectiveOn = effectiveOn || null;
    } else if (stageReason.trim() !== feature.stageReason) {
      body.stageReason = stageReason.trim();
    }
    const depsChanged =
      dependencyIds.length !== feature.dependencyIds.length ||
      dependencyIds.some((id) => !feature.dependencyIds.includes(id));
    if (depsChanged) body.dependencyIds = dependencyIds;
    if (Object.keys(body).length === 1) {
      onClose();
      return;
    }
    setError(null);
    setPending(true);
    try {
      const saved = await catalog.updateFeature(
        feature.id,
        body as Parameters<typeof catalog.updateFeature>[1],
      );
      void invalidate();
      onSaved(saved);
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        try {
          const latest = await catalog.getFeature(feature.id);
          setVersion(latest.version);
          void invalidate();
          setError('This feature changed. The latest version is loaded; review your draft and save again.');
        } catch (refreshErr) {
          setError(formatUserFacingError(refreshErr, 'The latest feature could not be loaded. Retry.'));
        }
      } else {
        setError(formatUserFacingError(err, 'The feature could not be saved. Try again.'));
      }
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent
        title="Edit feature"
        description="Update details, owner, area, parent or lifecycle. Stage changes are checked by the server."
        className={dialogContentClass}
      >
        <form aria-label="Edit feature" onSubmit={submit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            <Field label="Feature name" htmlFor="edit-feature-name">
              <input id="edit-feature-name" value={name} disabled={pending} maxLength={120} onChange={(e) => setName(e.target.value)} className={inputClass} />
            </Field>
            <Field label="Description" htmlFor="edit-feature-description">
              <textarea id="edit-feature-description" value={description} disabled={pending} onChange={(e) => setDescription(e.target.value)} className={textareaClass} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Area" htmlFor="edit-feature-area">
                <select id="edit-feature-area" value={areaId} disabled={pending} onChange={(e) => changeArea(e.target.value)} className={selectClass}>
                  {activeAreas.map((area) => <option key={area.id} value={area.id}>{area.name}</option>)}
                  {!activeAreas.some((area) => area.id === areaId) && <option value={areaId}>Current area</option>}
                </select>
              </Field>
              <Field label="Owner" htmlFor="edit-feature-owner">
                <select id="edit-feature-owner" value={ownerId} disabled={pending} onChange={(e) => setOwnerId(e.target.value)} className={selectClass}>
                  {ownerOptions.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
                </select>
              </Field>
              <Field
                label="Parent feature"
                htmlFor="edit-feature-parent"
                hint={hasChildren ? 'Move or promote subfeatures before nesting this feature.' : undefined}
              >
                <select
                  id="edit-feature-parent"
                  value={parentId}
                  disabled={pending || hasChildren}
                  onChange={(e) => setParentId(e.target.value)}
                  className={selectClass}
                >
                  <option value="">Top level</option>
                  {parentOptions.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
                </select>
              </Field>
              <Field label="Lifecycle stage" htmlFor="edit-feature-stage">
                <select id="edit-feature-stage" value={stage} disabled={pending} onChange={(e) => setStage(e.target.value)} className={selectClass}>
                  {STAGES.map((value) => <option key={value} value={value}>{STAGE_LABEL[value] ?? value}</option>)}
                </select>
              </Field>
            </div>
            {stage !== feature.stage || stageReason ? (
              <div className="grid gap-3 rounded-md border border-border p-3 sm:grid-cols-2">
                <Field label="Stage reason" htmlFor="edit-feature-reason" hint="Required for some stage changes.">
                  <input id="edit-feature-reason" value={stageReason} disabled={pending} onChange={(e) => setStageReason(e.target.value)} className={inputClass} />
                </Field>
                <Field label="Effective date" htmlFor="edit-feature-effective" hint="Required when deprecating live features.">
                  <input id="edit-feature-effective" type="date" value={effectiveOn} disabled={pending} onChange={(e) => setEffectiveOn(e.target.value)} className={inputClass} />
                </Field>
              </div>
            ) : null}
            <fieldset className="space-y-1 rounded-md border border-border p-3">
              <legend className="px-1 text-xs font-medium text-fg-2">Depends on</legend>
              <p className="px-2 text-[11px] text-fg-3">Feature dependencies are informative and cannot form cycles.</p>
              <div className="max-h-40 overflow-y-auto">
                {dependencyOptions.length === 0 ? (
                  <p className="px-2 py-2 text-xs text-fg-3">No other features available.</p>
                ) : (
                  dependencyOptions.map((entry) => (
                    <CheckboxRow
                      key={entry.id}
                      id={`edit-feature-dep-${entry.id}`}
                      checked={dependencyIds.includes(entry.id)}
                      disabled={pending}
                      onChange={(checked) => toggleDependency(entry.id, checked)}
                    >
                      {entry.label}
                    </CheckboxRow>
                  ))
                )}
              </div>
            </fieldset>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onClose}>Cancel</Button>
            <Button type="submit" size="sm" disabled={pending}>{pending ? 'Saving…' : 'Save feature'}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
