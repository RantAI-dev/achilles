import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Pencil, Plus, Search } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import type { WorkProduct } from '../../../../../api/clients/work/contexts';
import type { FeatureSummary, ProductArea } from '../client';
import { useAreasQuery, useFeaturesQuery } from '../data';
import type { ServerNavigation } from '../../contract';
import { canManageProductCandidate, findUser, useDirectoryIdentity } from '../../contexts/identity';
import { AreaDialog } from './AreaDialog';
import { CreateFeatureDialog } from './CreateFeatureDialog';
import { FeatureDetail } from './FeatureDetail';
import {
  Badge,
  EmptyState,
  ErrorState,
  LoadingState,
  ReadOnlyNotice,
  STAGE_LABEL,
  STAGE_TONE,
  checkboxClass,
  inputClass,
  selectClass,
} from '../ui';
import { useId, type ReactNode } from 'react';

export function CatalogTab({ product, open }: { product: WorkProduct; open: ServerNavigation['open'] }) {
  const { currentUser, users, isGuest } = useDirectoryIdentity();
  const canManage = !isGuest && !product.isArchived && canManageProductCandidate(currentUser, product);
  const [selectedFeatureId, setSelectedFeatureId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [areaFilter, setAreaFilter] = useState('');
  const [stageFilter, setStageFilter] = useState('all');
  const [showRetired, setShowRetired] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [areaDialog, setAreaDialog] = useState<{ editing?: ProductArea } | null>(null);
  const [createDialog, setCreateDialog] = useState<{ areaId?: string; parent?: FeatureSummary } | null>(null);

  const includeRetired = showRetired || stageFilter === 'retired';
  const areasQuery = useAreasQuery(product.id);
  const featuresQuery = useFeaturesQuery(product.id, includeRetired);
  const areas = areasQuery.data ?? [];
  const features = featuresQuery.data ?? [];

  const activeAreas = useMemo(() => areas.filter((area) => !area.isArchived), [areas]);
  const filteredAreas = areaFilter ? activeAreas.filter((area) => area.id === areaFilter) : activeAreas;

  const term = query.trim().toLowerCase();
  const activeFilter = Boolean(term) || Boolean(areaFilter) || stageFilter !== 'all';

  const matchesNonArea = (feature: FeatureSummary) => {
    if (stageFilter !== 'all' && feature.stage !== stageFilter) return false;
    if (!showRetired && stageFilter === 'all' && feature.stage === 'retired') return false;
    if (!term) return true;
    const owner = findUser(users, feature.ownerId)?.name ?? '';
    return (
      feature.name.toLowerCase().includes(term) ||
      feature.description.toLowerCase().includes(term) ||
      owner.toLowerCase().includes(term)
    );
  };
  const matches = (feature: FeatureSummary) =>
    (!areaFilter || feature.areaId === areaFilter) && matchesNonArea(feature);

  const matchedFeatures = features.filter(matches);
  const childMap = useMemo(() => {
    const map = new Map<string, FeatureSummary[]>();
    for (const feature of features) {
      if (!feature.parentId) continue;
      const list = map.get(feature.parentId) ?? [];
      list.push(feature);
      map.set(feature.parentId, list);
    }
    for (const list of map.values()) list.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return map;
  }, [features]);

  if (selectedFeatureId) {
    return (
      <FeatureDetail
        key={selectedFeatureId}
        product={product}
        featureId={selectedFeatureId}
        areas={areas}
        features={features}
        includedRetired={includeRetired}
        onBack={() => setSelectedFeatureId(null)}
        onOpenFeature={setSelectedFeatureId}
        open={open}
      />
    );
  }

  const loading = areasQuery.isPending || featuresQuery.isPending;
  const failedQuery = areasQuery.isError ? areasQuery : featuresQuery.isError ? featuresQuery : null;

  const toggleCollapsed = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const openCreate = (areaId?: string) => {
    setCreateDialog({ areaId });
  };

  return (
    <div className="min-w-0 space-y-4 p-4 md:px-6">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-2">
        <h2 className="text-base font-semibold tracking-[-0.01em] text-foreground">
          Feature catalog{' '}
          <span className="text-sm font-normal tabular-nums text-fg-3">
            {featuresQuery.isSuccess ? matchedFeatures.length : ''}
          </span>
        </h2>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" disabled={!canManage} onClick={() => setAreaDialog({})}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            New area
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!canManage || activeAreas.length === 0}
            onClick={() => openCreate(areaFilter || undefined)}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            New feature
          </Button>
        </div>
      </div>

      {product.isArchived ? (
        <ReadOnlyNotice>Archived. This product is read-only; catalog history remains readable.</ReadOnlyNotice>
      ) : !canManage ? (
        <ReadOnlyNotice>
          View only. Ask a product manager to manage areas, features and lifecycle stages.
        </ReadOnlyNotice>
      ) : null}

      <div className="flex min-w-0 flex-wrap items-end gap-2 rounded-lg border border-border bg-card p-3">
        <div className="min-w-[180px] flex-1 space-y-1">
          <label htmlFor="catalog-find" className="block text-xs font-medium text-fg-2">Find features</label>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-3" aria-hidden="true" />
            <input
              id="catalog-find"
              type="search"
              value={query}
              placeholder="Find a feature or owner"
              aria-label="Find features"
              onChange={(event) => setQuery(event.target.value)}
              className={`${inputClass} pl-8`}
            />
          </div>
        </div>
        <div className="w-[145px] min-w-0 space-y-1">
          <label htmlFor="catalog-area" className="block text-xs font-medium text-fg-2">Area</label>
          <select id="catalog-area" value={areaFilter} onChange={(e) => setAreaFilter(e.target.value)} className={selectClass}>
            <option value="">All areas</option>
            {activeAreas.map((area) => (
              <option key={area.id} value={area.id}>{area.name}</option>
            ))}
          </select>
        </div>
        <div className="w-[135px] min-w-0 space-y-1">
          <label htmlFor="catalog-stage" className="block text-xs font-medium text-fg-2">Lifecycle</label>
          <select id="catalog-stage" value={stageFilter} onChange={(e) => setStageFilter(e.target.value)} className={selectClass}>
            <option value="all">All stages</option>
            {Object.entries(STAGE_LABEL).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </div>
        <label className="flex min-h-9 items-center gap-2 pb-0.5 text-xs text-fg-2">
          <input
            type="checkbox"
            checked={showRetired}
            disabled={stageFilter === 'retired'}
            onChange={(e) => setShowRetired(e.target.checked)}
            className={checkboxClass}
          />
          Show retired
        </label>
      </div>

      {loading && <LoadingState label="Loading catalog…" />}
      {!loading && failedQuery && (
        <ErrorState
          error={failedQuery.error}
          fallback="The catalog could not be loaded."
          onRetry={() => {
            if (areasQuery.isError) void areasQuery.refetch();
            if (featuresQuery.isError) void featuresQuery.refetch();
          }}
        />
      )}

      {!loading && !failedQuery && featuresQuery.isSuccess && areasQuery.isSuccess && (
        <>
          {filteredAreas.every((area) => {
            const inArea = features.filter((feature) => feature.areaId === area.id);
            const roots = inArea.filter((feature) => !feature.parentId || !inArea.some((p) => p.id === feature.parentId));
            return !roots.some((root) => {
              const children = childMap.get(root.id) ?? [];
              return matches(root) || children.some(matches);
            });
          }) && matchedFeatures.length === 0 && (
            <EmptyState>
              {activeFilter ? 'No matching features. Clear a filter or create a feature.' : 'No features yet. Add the first feature to this product catalog.'}
            </EmptyState>
          )}

          {filteredAreas.map((area) => {
            const inArea = features.filter((feature) => feature.areaId === area.id);
            const roots = inArea
              .filter((feature) => !feature.parentId || !inArea.some((p) => p.id === feature.parentId))
              .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
            const rows: ReactNode[] = [];
            for (const root of roots) {
              const children = (childMap.get(root.id) ?? []).filter((child) => matches(child) || !activeFilter);
              const rootMatches = matches(root);
              const childMatches = activeFilter ? children.filter(matches) : children;
              if (activeFilter && !rootMatches && childMatches.length === 0) continue;
              const visibleChildren = activeFilter ? childMatches : children;
              const isCollapsed = collapsed.has(root.id);
              const hasChildren = (childMap.get(root.id)?.length ?? 0) > 0;
              const expandedNow = activeFilter || !isCollapsed;
              rows.push(
                <FeatureRow
                  key={root.id}
                  feature={root}
                  ownerName={findUser(users, root.ownerId)?.name ?? 'Unassigned'}
                  childCount={childMap.get(root.id)?.length ?? 0}
                  isChild={false}
                  hasToggle={hasChildren && !activeFilter}
                  expanded={expandedNow}
                  onToggle={() => toggleCollapsed(root.id)}
                  onOpen={() => setSelectedFeatureId(root.id)}
                />,
              );
              if (expandedNow) {
                for (const child of visibleChildren) {
                  if (activeFilter && !matches(child) && !rootMatches) continue;
                  rows.push(
                    <FeatureRow
                      key={child.id}
                      feature={child}
                      ownerName={findUser(users, child.ownerId)?.name ?? 'Unassigned'}
                      parentName={root.name}
                      isChild
                      onOpen={() => setSelectedFeatureId(child.id)}
                    />,
                  );
                }
              }
            }
            if (rows.length === 0 && activeFilter) return null;
            return (
              <section key={area.id} aria-label={`Area ${area.name}`} className="min-w-0 overflow-hidden rounded-lg border border-border bg-card">
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/35 px-3 py-2">
                  <h3 className="flex min-w-0 items-center gap-2 text-[13px] font-semibold text-foreground">
                    <span className="truncate">{area.name}</span>
                    <span className="text-[11px] font-normal tabular-nums text-fg-3">{inArea.length}</span>
                  </h3>
                  {canManage && (
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={`Add feature in ${area.name}`}
                        disabled={!canManage}
                        onClick={() => openCreate(area.id)}
                      >
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={`Edit area ${area.name}`}
                        disabled={!canManage}
                        onClick={() => setAreaDialog({ editing: area })}
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  )}
                </div>
                {rows.length === 0 ? (
                  <p className="px-3 py-4 text-xs text-fg-3">No features in this area yet.</p>
                ) : (
                  <div className="min-w-0 divide-y divide-border">{rows}</div>
                )}
              </section>
            );
          })}
        </>
      )}

      {areaDialog && (
        <AreaDialog
          productId={product.id}
          areas={areas}
          editing={areaDialog.editing}
          onClose={() => setAreaDialog(null)}
        />
      )}
      {createDialog && (
        <CreateFeatureDialog
          product={product}
          areas={areas}
          features={features}
          initialAreaId={createDialog.areaId}
          parent={
            createDialog.parent
              ? { id: createDialog.parent.id, areaId: createDialog.parent.areaId, name: createDialog.parent.name }
              : undefined
          }
          onClose={() => setCreateDialog(null)}
          onCreated={(created) => {
            setCreateDialog(null);
            setSelectedFeatureId(created.id);
          }}
        />
      )}
    </div>
  );
}

function FeatureRow({
  feature,
  ownerName,
  parentName,
  childCount,
  isChild,
  hasToggle,
  expanded,
  onToggle,
  onOpen,
}: {
  feature: FeatureSummary;
  ownerName: string;
  parentName?: string;
  childCount?: number;
  isChild: boolean;
  hasToggle?: boolean;
  expanded?: boolean;
  onToggle?: () => void;
  onOpen: () => void;
}) {
  const labelId = useId();
  return (
    <div className={`flex min-w-0 items-center gap-2 px-3 py-2 ${isChild ? 'pl-7' : ''}`}>
      {hasToggle ? (
        <button
          type="button"
          aria-label={`${expanded ? 'Collapse' : 'Expand'} ${feature.name}`}
          aria-expanded={expanded}
          onClick={onToggle}
          className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-fg-3 hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {expanded ? <ChevronDown className="h-4 w-4" aria-hidden="true" /> : <ChevronRight className="h-4 w-4" aria-hidden="true" />}
        </button>
      ) : (
        <span className="w-7 shrink-0" aria-hidden="true" />
      )}
      <button
        type="button"
        id={labelId}
        onClick={onOpen}
        className="min-w-0 flex-1 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <span className="block truncate text-[13px] font-medium text-foreground hover:underline">
          {feature.name}
        </span>
        <span className="block truncate text-[11px] text-fg-3">
          {parentName ? `${parentName} · ` : ''}
          {ownerName}
          {childCount ? ` · ${childCount} subfeature${childCount === 1 ? '' : 's'}` : ''}
        </span>
      </button>
      <Badge tone={STAGE_TONE[feature.stage] ?? 'gray'}>{STAGE_LABEL[feature.stage] ?? feature.stage}</Badge>
      <Button type="button" variant="ghost" size="sm" aria-label={`Open ${feature.name}`} onClick={onOpen}>
        <ChevronRight className="h-4 w-4" aria-hidden="true" />
      </Button>
    </div>
  );
}
