import React, { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  GitBranch,
  Layers,
  Plus,
  Search,
} from 'lucide-react';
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
  StageBadge,
  TextField,
} from '../ui/shared';
import type { TabBase } from '../ui/types';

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
            variant="outline"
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

      <div className="flex min-w-0 flex-wrap items-end gap-x-3 gap-y-2">
        <div className="min-w-[180px] flex-1 space-y-1">
          <label htmlFor="catalog-search" className="block text-xs font-medium text-fg-2">
            Find features
          </label>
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
        <div className="min-w-0 space-y-4">
          {visibleAreas.map((area) => {
            const areaRows = rows.filter((row) => row.feature.areaId === area.id);
            const totalInArea = productFeatures.filter((feature) => feature.areaId === area.id).length;
            if (!areaRows.length && active) return null;
            if (!areaRows.length && totalInArea === 0 && !active && visibleAreas.length > 1) {
              return (
                <section key={area.id} className="min-w-0">
                  <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                    <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                      <Layers className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                      {area.name}
                      <span className="font-normal tabular-nums text-muted-foreground">0</span>
                    </h3>
                    {canManage && !archived && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() => setFeatureDialog({ mode: 'new', areaId: area.id })}
                      >
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                        Add feature
                      </Button>
                    )}
                  </div>
                  <div className="rounded-lg border border-dashed border-border px-3 py-4 text-xs text-muted-foreground">
                    No features in this area yet.{' '}
                    {canManage && !archived && (
                      <button
                        type="button"
                        className="text-link hover:underline"
                        onClick={() => setFeatureDialog({ mode: 'new', areaId: area.id })}
                      >
                        Create the first feature
                      </button>
                    )}
                  </div>
                </section>
              );
            }
            if (!areaRows.length) return null;
            return (
              <section key={area.id} className="min-w-0">
                <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                  <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                    <Layers className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                    {area.name}
                    <span className="font-normal tabular-nums text-muted-foreground">
                      {active ? areaMatches[area.id] ?? 0 : areaRows.length}
                    </span>
                  </h3>
                  {canManage && !archived && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      onClick={() => setFeatureDialog({ mode: 'new', areaId: area.id })}
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      Add feature
                    </Button>
                  )}
                </div>
                <ul className="min-w-0 divide-y divide-border rounded-lg border border-border bg-card">
                  {areaRows.map(({ feature, parent, children }) => {
                    const isChild = !!feature.parentId;
                    const fold = folded.has(feature.id);
                    const owner = getUser(feature.ownerId);
                    const count = openWorkCount(feature.id);
                    const release = latestRelease(feature.id);
                    if (!active && isChild && parent && folded.has(parent.id)) return null;
                    return (
                      <li key={feature.id} className="min-w-0">
                        <div className="flex min-w-0 flex-wrap items-center gap-2 px-3 py-2.5 sm:flex-nowrap">
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            {!isChild && children.length > 0 && !active ? (
                              <button
                                type="button"
                                aria-label={`${fold ? 'Expand' : 'Collapse'} ${feature.name}`}
                                aria-expanded={!fold}
                                onClick={() =>
                                  setFolded((current) => {
                                    const next = new Set(current);
                                    if (next.has(feature.id)) next.delete(feature.id);
                                    else next.add(feature.id);
                                    return next;
                                  })
                                }
                                className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-muted-foreground outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40"
                              >
                                {fold ? (
                                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                                ) : (
                                  <ChevronDown className="h-4 w-4" aria-hidden="true" />
                                )}
                              </button>
                            ) : (
                              <span className="w-7 shrink-0" aria-hidden="true" />
                            )}
                            <span className="shrink-0 text-muted-foreground" aria-hidden="true">
                              {isChild ? (
                                <GitBranch className="h-4 w-4" />
                              ) : (
                                <Layers className="h-4 w-4" />
                              )}
                            </span>
                            <button
                              type="button"
                              onClick={() => onOpenFeature(feature.id)}
                              className="min-w-0 flex-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                            >
                              {active && isChild && parent && (
                                <span className="block truncate text-[11px] text-muted-foreground">
                                  {parent.name}
                                </span>
                              )}
                              <span className="flex min-w-0 items-center gap-1.5 text-[13px] font-medium text-foreground">
                                <span className="truncate">{feature.name}</span>
                                {children.length > 0 && (
                                  <span className="shrink-0 text-[11px] font-normal tabular-nums text-muted-foreground">
                                    {children.length}
                                  </span>
                                )}
                              </span>
                            </button>
                          </div>
                          <div className="flex shrink-0 flex-wrap items-center gap-2">
                            <StageBadge stage={feature.stage} />
                            <span className="hidden items-center gap-1.5 text-[12px] text-muted-foreground sm:inline-flex">
                              <UserAvatar user={owner} size="xs" />
                              <span className="max-w-24 truncate">{owner.name}</span>
                            </span>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs tabular-nums"
                              onClick={() => onOpenFeature(feature.id, 'work')}
                              title={`Open work for ${feature.name}`}
                            >
                              {count} open
                            </Button>
                            <span className="hidden max-w-28 truncate text-[11px] text-muted-foreground md:inline">
                              {release ? release.name.split(' · ')[0] : '—'}
                            </span>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 w-7 p-0"
                              aria-label={`Open ${feature.name}`}
                              onClick={() => onOpenFeature(feature.id)}
                            >
                              <ChevronRight className="h-4 w-4" aria-hidden="true" />
                            </Button>
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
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
