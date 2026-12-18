import React, { useMemo, useState } from 'react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import type { FeatureInput } from '../model/catalog';
import { descendantFeatureIds } from '../model/catalog';
import { featureWorkRows } from '../model/membership';
import { FEATURE_STAGES } from '../model/types';
import type { Feature, FeatureStage } from '../model/types';
import { useProductWorkStore } from '../store';
import {
  Badge,
  CheckField,
  DialogFooter,
  ErrorText,
  SelectField,
  StageBadge,
  TextField,
} from '../ui/shared';
import type { TabBase } from '../ui/types';

export const FeatureEditorDialog: React.FC<
  TabBase & {
    dialogOpen: boolean;
    onClose: () => void;
    editing?: Feature;
    defaultParentId?: string;
    defaultAreaId?: string;
    onSaved?: (id: string) => void;
  }
> = ({
  dialogOpen,
  onClose,
  editing,
  defaultParentId,
  defaultAreaId,
  onSaved,
  productKey,
  workspace,
  viewerId,
  currentUser,
  users,
  workspaces,
  teams,
  items,
  projects,
  clock,
}) => {
  const [name, setName] = useState(editing?.name ?? '');
  const [summary, setSummary] = useState(editing?.summary ?? '');
  const [areaId, setAreaId] = useState(
    editing?.areaId ?? defaultAreaId ?? workspace.areas[0]?.id ?? ''
  );
  const [parentId, setParentId] = useState(editing?.parentId ?? defaultParentId ?? '');
  const [ownerId, setOwnerId] = useState(editing?.ownerId ?? workspace.meta.ownerId ?? currentUser.id);
  const [stage, setStage] = useState<FeatureStage>(editing?.stage ?? 'Planned');
  const [dependsOn, setDependsOn] = useState<string[]>(editing?.dependsOn ?? []);
  const [reason, setReason] = useState('');
  const [effectiveDate, setEffectiveDate] = useState(editing?.effectiveDate ?? '');
  const [replacementId, setReplacementId] = useState(editing?.replacementId ?? '');
  const [migrationNote, setMigrationNote] = useState(editing?.migrationNote ?? '');
  const [error, setError] = useState<string | null>(null);

  const hasChildren = editing ? workspace.features.some((feature) => feature.parentId === editing.id) : false;
  const areaOptions = workspace.areas.map((area) => ({ value: area.id, label: area.name }));
  const parentOptions = [
    { value: '', label: hasChildren ? 'Top level (required for subfeatures)' : 'Top level' },
    ...workspace.features
      .filter(
        (feature) =>
          !feature.parentId &&
          feature.areaId === areaId &&
          feature.id !== editing?.id &&
          (!editing || !descendantFeatureIds(workspace, editing.id).includes(feature.id)) &&
          feature.stage !== 'Retired'
      )
      .map((feature) => ({ value: feature.id, label: feature.name })),
  ];
  const ownerOptions = users
    .filter((user) => user.orgRole !== 'guest')
    .map((user) => ({ value: user.id, label: user.name }));

  const dependencyGroups = useMemo(() => {
    const groups = new Map<string, { name: string; features: Feature[] }>();
    for (const [wsKey, ws] of Object.entries(workspaces)) {
      if (!wsKey.startsWith(`${viewerId}::`)) continue;
      const context = teams.contexts.find((entry) => entry.key === ws.productKey);
      const list = ws.features.filter(
        (feature) =>
          feature.id !== editing?.id &&
          (feature.stage !== 'Retired' || dependsOn.includes(feature.id))
      );
      if (!list.length) continue;
      groups.set(ws.productKey, { name: context?.name ?? ws.productKey, features: list });
    }
    return [...groups.entries()];
  }, [workspaces, viewerId, teams.contexts, editing?.id, dependsOn]);

  const stageChanged = !!editing && editing.stage !== stage;
  const needsReason =
    stageChanged &&
    (stage === 'Planned' ||
      stage === 'Deprecated' ||
      stage === 'Live' ||
      (editing && editing.stage === 'Retired'));

  const save = () => {
    setError(null);
    const input: FeatureInput = {
      name,
      summary,
      areaId,
      parentId: parentId || undefined,
      ownerId,
      stage,
      dependsOn,
      effectiveDate: effectiveDate || undefined,
      replacementId: replacementId || undefined,
      migrationNote,
    };
    const openWorkIds = editing
      ? featureWorkRows(
          workspace,
          items,
          projects,
          editing.id,
          true
        )
          .filter(
            (row) =>
              row.task.issueType !== 'epic' &&
              row.task.status !== 'done' &&
              row.task.status !== 'declined'
          )
          .map((row) => row.task.id)
      : [];
    const descendants = editing ? new Set(descendantFeatureIds(workspace, editing.id)) : new Set<string>();
    const plannedReleaseCount = editing
      ? workspace.releases.filter((release) => {
          if (release.status !== 'Planned') return false;
          const linkedItem = release.itemIds.some((itemId) =>
            (workspace.featureLinks[itemId] ?? []).some((featureId) => descendants.has(featureId))
          );
          return linkedItem;
        }).length
      : 0;
    const result = useProductWorkStore.getState().saveFeature(
      viewerId,
      productKey,
      input,
      editing?.id,
      currentUser.id,
      clock,
      {
        reason,
        effectiveDate: effectiveDate || undefined,
        replacementId: replacementId || undefined,
        migrationNote,
        openWorkIds,
        plannedReleaseCount,
      }
    );
    if (result.error) {
      setError(result.error);
      return;
    }
    onClose();
    if (result.id && onSaved) onSaved(result.id);
  };

  return (
    <Dialog open={dialogOpen} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        title={editing ? 'Edit feature' : defaultParentId ? 'New subfeature' : 'New feature'}
        className="max-w-2xl"
      >
        <div className="max-h-[70vh] space-y-4 overflow-y-auto px-5 py-4">
          {editing && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              Current stage <StageBadge stage={editing.stage} />
            </div>
          )}
          <TextField
            label="Feature name"
            value={name}
            onChange={setName}
            placeholder="e.g. Team scheduling"
            required
          />
          <TextField
            label="Description"
            value={summary}
            onChange={setSummary}
            textarea
            placeholder="Which capability does this provide?"
          />
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <SelectField
              label="Area"
              value={areaId}
              onChange={(next) => {
                setAreaId(next);
                setParentId('');
              }}
              options={areaOptions}
              hint={hasChildren ? 'Moving the area carries its subfeatures.' : undefined}
            />
            <SelectField
              label="Parent feature"
              value={parentId}
              onChange={setParentId}
              options={parentOptions}
              disabled={hasChildren}
              hint={
                hasChildren
                  ? 'A feature with subfeatures stays at the top level.'
                  : 'Features support two levels: parent and subfeature.'
              }
            />
            <SelectField label="Owner" value={ownerId} onChange={setOwnerId} options={ownerOptions} />
            <SelectField
              label="Stage"
              value={stage}
              onChange={(value) => setStage(value as FeatureStage)}
              options={FEATURE_STAGES.map((value) => ({ value, label: value }))}
            />
          </div>

          {stageChanged && (
            <div className="space-y-3 rounded-md border border-border bg-muted/30 p-3">
              <p className="text-xs font-medium text-fg-2">
                Lifecycle change · {editing?.stage} → {stage}
              </p>
              {stage === 'Deprecated' && (
                <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                  <TextField
                    label="Effective date"
                    type="date"
                    value={effectiveDate}
                    onChange={setEffectiveDate}
                    required
                  />
                  <SelectField
                    label="Replacement feature"
                    value={replacementId}
                    onChange={setReplacementId}
                    options={[
                      { value: '', label: 'No replacement' },
                      ...workspace.features
                        .filter(
                          (feature) =>
                            feature.id !== editing?.id && feature.productKey === productKey
                        )
                        .map((feature) => ({ value: feature.id, label: feature.name })),
                    ]}
                  />
                  {replacementId && (
                    <div className="sm:col-span-2">
                      <TextField
                        label="Migration message"
                        value={migrationNote}
                        onChange={setMigrationNote}
                        placeholder="Tell users what to use instead."
                      />
                    </div>
                  )}
                </div>
              )}
              {needsReason || stage === 'Deprecated' ? (
                <TextField
                  label="Reason"
                  value={reason}
                  onChange={setReason}
                  placeholder="Why is this stage changing?"
                />
              ) : null}
              {stage === 'Retired' && (
                <p className="text-xs text-muted-foreground">
                  Retiring is checked on save. Active subfeatures, incoming dependencies, open work and planned releases block it.
                </p>
              )}
            </div>
          )}

          <div className="space-y-2">
            <h3 className="text-[13px] font-semibold text-foreground">Depends on</h3>
            <p className="text-[11px] text-muted-foreground">
              Product relationships are informative. Set delivery blockers on individual work items.
            </p>
            <div className="max-h-44 space-y-2 overflow-y-auto rounded-md border border-border p-2">
              {dependencyGroups.map(([key, group]) => (
                <div key={key} className="space-y-1">
                  <p className="text-xs font-medium text-fg-2">{group.name}</p>
                  {group.features.map((feature) => (
                    <div key={feature.id} className="flex items-center gap-2 rounded px-1 py-1">
                      <CheckField
                        label={feature.name}
                        checked={dependsOn.includes(feature.id)}
                        onCheckedChange={(checked) =>
                          setDependsOn((current) =>
                            checked
                              ? [...current, feature.id]
                              : current.filter((id) => id !== feature.id)
                          )
                        }
                      />
                      {feature.stage === 'Retired' && <Badge tone="gray">Retired</Badge>}
                    </div>
                  ))}
                </div>
              ))}
              {dependencyGroups.length === 0 && (
                <p className="text-xs text-muted-foreground">No other features available.</p>
              )}
            </div>
          </div>
          <p className="text-[11px] text-muted-foreground">
            Feature dependencies cannot create cycles. Product structure is checked again when saving.
          </p>
          <ErrorText>{error}</ErrorText>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" onClick={save}>
            {editing ? 'Save changes' : 'Create feature'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

