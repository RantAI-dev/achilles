import React, { useMemo, useState } from 'react';
import { Plus, Search } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { UserAvatar } from '../../../../components/ui/UserAvatar';
import type { CatalogFilter } from '../model/types';
import { FEATURE_STAGES } from '../model/types';
import { descendantFeatureIds, filterCatalog } from '../model/catalog';
import { featureWorkRows } from '../model/membership';
import { FeatureEditorDialog } from './FeatureEditorDialog';
import { useProductWorkStore } from '../store';
import {
  CheckField,
  DialogFooter,
  ErrorText,
  SelectField,
  STAGE_TONE,
  TextField,
} from '../ui/shared';
import type { TabBase } from '../ui/types';
import { FeatureTable, type FeatureArea, type FeatureItem } from '../../workOutline';

const DEFAULT_FILTER: CatalogFilter = {
  query: '',
  areaId: '',
  stage: 'All',
  showRetired: false,
};

export const defaultCatalogFilter = DEFAULT_FILTER;

export const CatalogTab: React.FC<
  TabBase & {
    filter: CatalogFilter;
    onFilterChange: (filter: CatalogFilter) => void;
    onOpenFeature: (featureId: string, tab?: string) => void;
  }
> = ({
  productKey,
  workspace,
  canManage,
  archived,
  viewerId,
  teams,
  items,
  projects,
  getUser,
  currentUser,
  filter,
  onFilterChange,
  onOpenFeature,
  clock,
  ...base
}) => {
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const [areaDialog, setAreaDialog] = useState(false);
  const [featureDialog, setFeatureDialog] = useState<
    | { mode: 'new'; areaId?: string; parentId?: string }
    | { mode: 'edit'; featureId: string }
    | null
  >(null);
  const productFeatures = workspace.features;
  const { rows, matchCount, areaMatches } = useMemo(
    () => filterCatalog(workspace, filter, (id) => getUser(id).name),
    [workspace, filter, getUser]
  );
  const active =
    !!filter.query.trim() || filter.stage !== 'All' || !!filter.areaId;
  const visibleAreas = workspace.areas.filter(
    (area) => !filter.areaId || filter.areaId === area.id
  );
  const projectMap = new Map(projects.map((project) => [project.id, project]));
  const editingFeature =
    featureDialog?.mode === 'edit'
      ? productFeatures.find((feature) => feature.id === featureDialog.featureId)
      : undefined;

  const openWorkCount = (featureId: string) => {
    const related = new Set(descendantFeatureIds(workspace, featureId));
    return featureWorkRows(workspace, items, projects, featureId, true).filter((row) => {
      const task = row.task;
      if (task.issueType === 'epic') return false;
      if (task.status === 'done' || task.status === 'declined') return false;
      if (task.projectId) {
        const project = projectMap.get(task.projectId);
        if (project && project.status === 'archived') return false;
      }
      return row.featureIds.some((id) => related.has(id));
    }).length;
  };

  const latestRelease = (featureId: string) => {
    const related = new Set(descendantFeatureIds(workspace, featureId));
    return workspace.releases
      .filter(
        (release) =>
          release.status === 'Released' &&
          ((release.snapshot?.features ?? []).some((entry) => related.has(entry.id)) ||
            release.itemIds.some((itemId) =>
              (workspace.featureLinks[itemId] ?? []).some((id) => related.has(id))
            ))
      )
      .sort((a, b) => (b.releasedAt ?? b.plannedDate).localeCompare(a.releasedAt ?? a.plannedDate))[0];
  };

  const tableAreas = visibleAreas.flatMap((area): FeatureArea[] => {
    const shown = rows.filter(
      (row) => row.feature.areaId === area.id && (active || !row.parent || !folded.has(row.parent.id)),
    );
    if (!shown.length && active) return [];
    return [{
      id: area.id,
      name: area.name,
      count: active ? areaMatches[area.id] ?? 0 : productFeatures.filter((feature) => feature.areaId === area.id).length,
      features: shown.map(({ feature, parent, children }, index): FeatureItem => {
        const owner = getUser(feature.ownerId);
        return {
          id: feature.id,
          name: feature.name,
          isChild: !!feature.parentId,
          isLast: shown[index + 1]?.feature.parentId !== feature.parentId,
          childCount: children.length,
          expanded: !feature.parentId && children.length > 0 && !active ? !folded.has(feature.id) : undefined,
          parentLabel: active ? parent?.name : undefined,
          stage: { label: feature.stage, tone: `cal-tone-${STAGE_TONE[feature.stage]}` },
          owner: { name: owner.name, avatar: <UserAvatar user={owner} size="xs" /> },
          openWork: openWorkCount(feature.id),
          release: latestRelease(feature.id)?.name.split(' · ')[0] ?? '',
        };
      }),
    }];
  });

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-2">
        <h2 className="text-base font-semibold tracking-[-0.01em] text-foreground">
          Feature catalog{' '}
          <span className="text-sm font-normal tabular-nums text-muted-foreground">{matchCount}</span>
        </h2>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-link"
            disabled={!canManage || archived}
            title={!canManage ? 'View only — ask a product manager to add areas.' : undefined}
            onClick={() => setAreaDialog(true)}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            New area
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!canManage || archived || workspace.areas.length === 0}
            title={!canManage ? 'View only — ask a product manager to add features.' : undefined}
            onClick={() => setFeatureDialog({ mode: 'new', areaId: filter.areaId || undefined })}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            New feature
          </Button>
        </div>
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="min-w-[180px] flex-1 md:max-w-xs">
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <input
              id="catalog-search"
              type="search"
              value={filter.query}
              onChange={(event) =>
                onFilterChange({ ...filter, query: event.target.value })
              }
              placeholder="Find a feature or owner"
              aria-label="Find features"
              className="h-9 w-full min-w-0 rounded-md border border-input bg-background pl-8 pr-3 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/30"
            />
          </div>
        </div>
        <div className="w-[150px] min-w-0">
          <SelectField
            label="Area"
            hideLabel
            value={filter.areaId}
            onChange={(value) => onFilterChange({ ...filter, areaId: value })}
            options={[
              { value: '', label: 'All areas' },
              ...workspace.areas.map((area) => ({ value: area.id, label: area.name })),
            ]}
          />
        </div>
        <div className="w-[140px] min-w-0">
          <SelectField
            label="Status"
            hideLabel
            value={filter.stage}
            onChange={(value) =>
              onFilterChange({
                ...filter,
                stage: value as CatalogFilter['stage'],
                showRetired: value === 'Retired' ? true : filter.showRetired,
              })
            }
            options={[
              { value: 'All', label: 'All stages' },
              ...FEATURE_STAGES.map((stage) => ({ value: stage, label: stage })),
            ]}
          />
        </div>
        <div className="flex h-9 items-center">
          <CheckField
            label="Show retired"
            checked={filter.showRetired}
            onCheckedChange={(checked) => onFilterChange({ ...filter, showRetired: checked })}
          />
        </div>
      </div>

      {active && (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>Filters are active. Counts show matching rows only.</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => onFilterChange(DEFAULT_FILTER)}
          >
            Clear filters
          </Button>
        </div>
      )}

      {rows.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border px-4 py-10 text-center">
          <p className="text-[13px] font-medium text-foreground">{productFeatures.length === 0 ? 'No features yet' : 'No matching features'}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {productFeatures.length === 0
              ? 'Features describe what the product does. Work, releases and feedback link to them.'
              : 'Clear a filter or create a feature in this product.'}
          </p>
          <div className="mt-3 flex flex-wrap justify-center gap-2">
            {active && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onFilterChange(DEFAULT_FILTER)}
              >
                Reset filters
              </Button>
            )}
            {canManage && !archived && workspace.areas.length > 0 && (
              <Button
                type="button"
                size="sm"
                onClick={() => setFeatureDialog({ mode: 'new', areaId: filter.areaId || undefined })}
              >
                New feature
              </Button>
            )}
          </div>
        </div>
      ) : (
        <FeatureTable
          areas={tableAreas}
          onOpen={(id) => onOpenFeature(id)}
          onOpenWork={(id) => onOpenFeature(id, 'work')}
          onToggle={(id) =>
            setFolded((current) => {
              const next = new Set(current);
              if (!next.delete(id)) next.add(id);
              return next;
            })
          }
          onAdd={canManage && !archived ? (areaId) => setFeatureDialog({ mode: 'new', areaId }) : undefined}
        />
      )}

      <div className="flex flex-wrap gap-4 text-[11px] text-muted-foreground">
        {workspace.features.some((feature) => feature.stage === 'Retired') && (
          <span>Retired features remain in history and old releases.</span>
        )}
      </div>

      {areaDialog && (
        <AreaDialog
          open={areaDialog}
          onClose={() => setAreaDialog(false)}
          onSave={(name) => {
            const error = useProductWorkStore
              .getState()
              .saveArea(viewerId, productKey, { name }, currentUser.id, clock);
            if (error) return error;
            onFilterChange({ ...filter, areaId: '' });
            setAreaDialog(false);
            return null;
          }}
        />
      )}

      {featureDialog && (
        <FeatureEditorDialog
          {...base}
          productKey={productKey}
          productName={base.productName}
          archived={archived}
          canManage={canManage}
          workspace={workspace}
          viewerId={viewerId}
          teams={teams}
          items={items}
          projects={projects}
          currentUser={currentUser}
          getUser={getUser}
          clock={clock}
          dialogOpen={featureDialog.mode === 'new' || !!editingFeature}
          onClose={() => setFeatureDialog(null)}
          editing={editingFeature}
          defaultAreaId={featureDialog.mode === 'new' ? featureDialog.areaId : undefined}
          defaultParentId={featureDialog.mode === 'new' ? featureDialog.parentId : undefined}
          onSaved={(id) => {
            if (featureDialog.mode === 'new') onOpenFeature(id);
          }}
        />
      )}
    </div>
  );
};

const AreaDialog: React.FC<{
  open: boolean;
  onClose: () => void;
  onSave: (name: string) => string | null;
}> = ({ open, onClose, onSave }) => {
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent title="New area" className="max-w-md">
        <div className="space-y-3 px-5 py-4">
          <TextField label="Area name" value={name} onChange={setName} placeholder="e.g. Billing" />
          <ErrorText>{error}</ErrorText>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => {
              const message = onSave(name);
              if (message) setError(message);
              else setName('');
            }}
          >
            Save area
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
