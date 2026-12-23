import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDirectory } from '../../../../api/queries/useContacts';
import { useTeams } from '../../../../api/queries/useTeams';
import { formatMutationError } from '../../../../api/errors';
import type { WorkItemDetail, WorkItemSummary, SavedWorkView } from '../../../../api/clients/work/items';
import type { WorkProduct, WorkProject } from '../../../../api/clients/work/contexts';
import type { TeamResponse } from '../../../../api/clients/teams';
import { useAchilles } from '../../../../store/AchillesContext';
import { cn } from '../../../../lib/cn';
import { useAccess } from '../../../../api/AccessProvider';
import {
  emptyExplorer,
  hasCriteria,
  localDay,
  type Explorer,
} from '../../workQuery/contract';
import { filterRows } from '../../workQuery/engine';
import { ExplorerControls } from '../../workQuery/ui';
import {
  useWorkApi,
  useWorkScope,
  useIdempotencyKey,
  isGuestUser,
  isWorkConflict,
  isWorkRefused,
} from './api';
import {
  flattenPages,
  useResolvedWorkRefs,
  useWorkItemsList,
  useWorkProducts,
  useWorkProjects,
} from './queries';
import { mergePeople, type PersonOption } from './people';
import { buildQueryData, rowsToItems, type SummaryWithFacets } from './rowModel';
import {
  decodeSavedView,
  groupFromExplorer,
  groupingForWorkGroup,
} from './savedViewModel';
import { inPersonalBucket } from '../personal';
import type { TasksFilter } from '../../../../store/types';
import { useAllPages } from './useAllPages';
import { statusLabel } from './labels';
import {
  DEFAULT_COLUMNS,
  DEFAULT_FILTERS,
  activeFilterCount,
  hasActiveFilters,
  type ColumnPrefs,
  type CreateDefaults,
  type WorkFilterState,
  type WorkItemChanges,
  type WorkGroup,
  type WorkLayout,
  type WorkSort,
} from './types';
import { ItemsToolbar } from './ItemsToolbar';
import { ItemsGroupedResults } from './ItemsResults';
import { ItemsEmptyPanel, ItemsErrorPanel, WorkUnavailable } from './ItemsStatePanels';
import { ListSkeleton } from './ItemBits';
import { CreateWorkDialog } from './CreateWorkDialog';
import { WorkDetailPanel } from './WorkDetailPanel';
import { BulkEditDialog } from './BulkEditDialog';
import { SavedViewsControls } from './SavedViewsControls';

export interface ServerItemsProps {
  projectId?: string;
  productId?: string;
  teamId?: string;
  openOnly?: boolean;
  itemId?: string;
  onOpen: (itemId: string | null) => void;
  mine?: boolean;
  personalBucket?: TasksFilter;
  renderResources?: (item: WorkItemDetail) => React.ReactNode;
}

function ServerItemsApi(props: ServerItemsProps) {
  const { projectId, productId, teamId, itemId, mine = false, onOpen, renderResources } = props;
  const api = useWorkApi();
  const app = useAchilles();
  const keys = useIdempotencyKey();
  const directory = useDirectory();
  const teamsQuery = useTeams();
  const projectsQuery = useWorkProjects();
  const productsQuery = useWorkProducts();

  const { personalBucket, openOnly } = props;
  const context = useMemo(
    () => ({ projectId, productId, teamId, mine, personalBucket }),
    [projectId, productId, teamId, mine, personalBucket],
  );
  const [filters, setFilters] = useState<WorkFilterState>(DEFAULT_FILTERS);
  const [layout, setLayout] = useState<WorkLayout>('List');
  const [sort, setSort] = useState<WorkSort>('Due date');
  const [columns, setColumns] = useState<ColumnPrefs>({ ...DEFAULT_COLUMNS });
  const [explorer, setExplorer] = useState<Explorer>(() => emptyExplorer());
  const [loadAllRequested, setLoadAllRequested] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkOpen, setBulkOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createDefaults, setCreateDefaults] = useState<CreateDefaults | undefined>(undefined);
  const [liveMessage, setLiveMessage] = useState('');
  const [boardError, setBoardError] = useState('');
  const [boardPendingId, setBoardPendingId] = useState<string | null>(null);

  const today = localDay();
  const listFilters = useMemo(() =>
    openOnly && !filters.category ? { ...filters, category: 'open' } : filters,
  [openOnly, filters]);
  const itemsQuery = useWorkItemsList(context, listFilters, sort);
  const items = useMemo<SummaryWithFacets[]>(
    () =>
      flattenPages<SummaryWithFacets>(itemsQuery.data?.pages ?? []).filter(
        (item) => (!personalBucket || inPersonalBucket(item, personalBucket, today))
          && (!((openOnly && !filters.category) || filters.category === 'open') ||
              (item.typeKey !== 'epic' && ['backlog', 'todo', 'in_progress', 'in_review'].includes(item.category))),
      ),
    [itemsQuery.data, filters.category, openOnly, personalBucket, today],
  );
  const projects = useMemo<WorkProject[]>(
    () => flattenPages<WorkProject>(projectsQuery.data?.pages ?? []),
    [projectsQuery.data],
  );
  const products = useMemo<WorkProduct[]>(
    () => flattenPages<WorkProduct>(productsQuery.data?.pages ?? []),
    [productsQuery.data],
  );
  const teams = useMemo<TeamResponse[]>(
    () => (teamsQuery.data ?? []).slice(),
    [teamsQuery.data],
  );
  const people = useMemo<PersonOption[]>(
    () => mergePeople(directory.data ?? [], app.currentUser),
    [directory.data, app.currentUser],
  );
  const isGuest = isGuestUser(app.currentUser.orgRole);
  const canCreate = !isGuest;
  const canBulkEdit = !isGuest;

  const queryData = useMemo(
    () =>
      buildQueryData(
        items,
        { projects, products, teams, people },
        app.currentUser.id,
        today,
      ),
    [items, projects, products, teams, people, app.currentUser.id, today],
  );
  const queryRows = queryData.rows;
  const queryContext = queryData.context;
  const criteria = useMemo(
    () => ({ where: explorer.where, order: explorer.order }),
    [explorer.where, explorer.order],
  );
  const filteredRows = useMemo(
    () => filterRows(queryRows, criteria, queryContext),
    [queryRows, criteria, queryContext],
  );
  const itemById = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  const filteredItems = useMemo(
    () => rowsToItems(filteredRows, itemById),
    [filteredRows, itemById],
  );

  const needsAllPages =
    hasCriteria(explorer) || layout !== 'List' || !!personalBucket || !!openOnly || loadAllRequested;
  const resetKey = useMemo(
    () =>
      JSON.stringify({
        projectId,
        productId,
        teamId,
        mine,
        filters: listFilters,
        sort,
      }),
    [projectId, productId, teamId, mine, listFilters, sort],
  );
  const allPages = useAllPages(itemsQuery, needsAllPages, resetKey);
  const allPagesComplete =
    Boolean(itemsQuery.data) &&
    !itemsQuery.hasNextPage &&
    !itemsQuery.isFetchingNextPage;
  const allPagesError = needsAllPages
    ? allPages.repeatedCursor
      ? 'A work page repeated while loading. Results stay hidden until loading can continue safely.'
      : itemsQuery.isFetchNextPageError ||
          (itemsQuery.isError && itemsQuery.hasNextPage && items.length > 0)
        ? formatMutationError(itemsQuery.error)
        : null
    : null;
  const displayReady = !needsAllPages || (allPagesComplete && !allPagesError);

  const selectedCount = selectedIds.size;
  const advancedActive = hasCriteria(explorer);
  const displayGroup = groupFromExplorer(explorer.groups);

  const contextKey = `${projectId ?? ''}|${productId ?? ''}|${teamId ?? ''}|${personalBucket ?? mine}|${openOnly}`;
  const contextKeyRef = useRef(contextKey);
  useEffect(() => {
    if (contextKeyRef.current === contextKey) return;
    contextKeyRef.current = contextKey;
    setSelectedIds(new Set());
    setBulkOpen(false);
    setLoadAllRequested(false);
  }, [contextKey]);

  useEffect(() => {
    if (!displayReady) return;
    const ids = new Set(filteredItems.map((item) => item.id));
    setSelectedIds((previous) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of previous) {
        if (ids.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : previous;
    });
  }, [displayReady, filteredItems]);

  const listGetRef = useResolvedWorkRefs(
    parentIdsOf(filteredItems),
    filteredItems,
  );
  const observedTypeKeys = useMemo(
    () => [...new Set(items.map((item) => item.typeKey))].sort(),
    [items],
  );

  const openCreate = (defaults?: CreateDefaults) => {
    setCreateDefaults(defaults);
    setCreateOpen(true);
  };

  const resetFilters = () => {
    setFilters({ ...DEFAULT_FILTERS });
  };

  const resetAdvanced = () => {
    setExplorer(emptyExplorer());
    setLoadAllRequested(false);
  };

  const resetAllFilters = () => {
    resetFilters();
    resetAdvanced();
  };

  const handleExplorerChange = (next: Explorer) => {
    setExplorer(next);
  };

  const handleGroupChange = (next: WorkGroup) => {
    const grouping = groupingForWorkGroup(next);
    setExplorer((previous) => ({
      ...previous,
      groups: grouping ? [grouping] : [],
    }));
  };

  const handleSortChange = (next: WorkSort) => {
    setSort(next);
    setExplorer((previous) =>
      previous.order.length > 0 ? { ...previous, order: [] } : previous,
    );
  };

  const applySavedView = (view: SavedWorkView) => {
    const definition = decodeSavedView(view);
    setFilters(definition.filters);
    setSort(definition.sort);
    setLayout(definition.layout);
    setColumns(definition.columns);
    setExplorer(definition.explorer);
    setLoadAllRequested(false);
    setSelectedIds(new Set());
    setBulkOpen(false);
  };

  const onExplore = useCallback(() => setLoadAllRequested(true), []);

  const toggleSelect = useCallback((id: string, checked: boolean) => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const runBoardTransition = async (item: WorkItemSummary, category: string) => {
    if (boardPendingId) return;
    setBoardError('');
    setBoardPendingId(item.id);
    try {
      const detail = await api.items.getWorkItem(item.id);
      const reason =
        detail.typeKey === 'epic'
          ? 'Epic status follows its children.'
          : detail.typeKey === 'approval'
            ? 'Approval status changes through its decision.'
            : detail.isArchived
              ? 'Archived work is read-only.'
              : detail.isBlocked
                ? 'Resolve blockers before moving this work.'
                : !detail.capabilities.canTransition
                  ? 'You cannot change the status of this work.'
                  : null;
      if (reason) {
        setBoardError(`${item.key}: ${reason}`);
        setLiveMessage(`Move refused. ${reason}`);
        return;
      }
      if (detail.category === category) return;
      const body = { expectedVersion: detail.version, category };
      const updated = await api.items.transitionWorkItem(item.id, body, {
        idempotencyKey: keys.keyFor(body),
      });
      keys.reset();
      api.putDetail(updated);
      await api.invalidate();
      setLiveMessage(`Moved ${item.key} to ${statusLabel(item.typeKey, category)}.`);
    } catch (caught) {
      if (isWorkConflict(caught)) await api.invalidate();
      setBoardError(`${item.key}: ${formatMutationError(caught)}`);
      setLiveMessage('Move refused.');
    } finally {
      setBoardPendingId(null);
    }
  };

  const applyBulkEdit = async (changes: WorkItemChanges): Promise<string | null> => {
    if (isGuest) return 'Bulk edit is not available for guests.';
    const selectedItems = filteredItems.filter((item) => selectedIds.has(item.id));
    if (selectedItems.length === 0) return 'Select at least one work item in this view.';
    if (selectedItems.length > 100) {
      return 'Bulk edit accepts up to 100 items at a time. Deselect items to continue.';
    }
    const body = {
      targets: selectedItems.map((item) => ({ id: item.id, expectedVersion: item.version })),
      changes,
    };
    try {
      await api.items.bulkEditWorkItems(body, { idempotencyKey: keys.keyFor(body) });
      keys.reset();
      setSelectedIds(new Set());
      setLiveMessage(`Updated ${selectedItems.length} ${selectedItems.length === 1 ? 'item' : 'items'}.`);
      await api.invalidate();
      return null;
    } catch (caught) {
      if (isWorkConflict(caught)) {
        await api.invalidate();
        return `${formatMutationError(caught)} Latest versions were loaded; your selection and changes were kept. Review and apply again.`;
      }
      return formatMutationError(caught);
    }
  };

  const refusedList = Boolean(itemsQuery.error && isWorkRefused(itemsQuery.error));
  const initialError =
    itemsQuery.isError && items.length === 0 && !refusedList ? itemsQuery.error : null;
  const refreshError =
    itemsQuery.isError && items.length > 0 && !itemsQuery.isFetchNextPageError && !refusedList
      ? itemsQuery.error
      : null;
  const nextPageError =
    !needsAllPages && itemsQuery.isFetchNextPageError && !refusedList
      ? itemsQuery.error
      : null;
  const filtersActive = hasActiveFilters(filters) || activeFilterCount(filters, context) > 0;
  const emptyFiltered = filtersActive || advancedActive;
  const loadingAll =
    needsAllPages &&
    !displayReady &&
    !initialError &&
    !allPagesError &&
    !refusedList;

  const displayItems = displayReady && !refusedList ? filteredItems : [];

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 text-foreground">
      <section
        className={cn(
          'flex min-h-0 min-w-0 flex-1 flex-col gap-3 px-4 pt-3 md:px-6 md:pt-4',
          itemId && 'max-lg:hidden',
        )}
      >
        <ItemsToolbar
          filters={filters}
          onFiltersChange={setFilters}
          context={context}
          layout={layout}
          onLayoutChange={setLayout}
          sort={sort}
          onSortChange={handleSortChange}
          group={displayGroup}
          onGroupChange={handleGroupChange}
          columns={columns}
          onColumnsChange={setColumns}
          count={displayReady ? filteredItems.length : 0}
          countPending={needsAllPages && !displayReady}
          canCreate={canCreate}
          onNewWork={() => openCreate(undefined)}
          projects={projects}
          products={products}
          teams={teams}
          people={people}
          observedTypeKeys={observedTypeKeys}
          savedViews={
            <SavedViewsControls
              definition={{ filters, explorer, sort, layout, columns }}
              onApply={applySavedView}
              canManage={!isGuest}
            />
          }
          onBulkEdit={canBulkEdit ? () => setBulkOpen(true) : undefined}
          selectedCount={selectedCount}
          advancedActive={advancedActive}
          onResetAdvanced={resetAdvanced}
        />

        <div className="w-full min-w-0">
          <ExplorerControls
            value={explorer}
            onChange={handleExplorerChange}
            context={queryContext}
            rows={queryRows}
            onExplore={onExplore}
            loading={loadingAll}
          />
        </div>

        <p aria-live="polite" className="sr-only">
          {liveMessage}
        </p>
        {boardError && (
          <p
            role="alert"
            className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-3 py-2 text-xs text-[var(--ce-text)]"
          >
            {boardError}
          </p>
        )}

        <div className="flex min-h-0 flex-1 flex-col" aria-busy={itemsQuery.isFetching || undefined}>
          {refusedList ? (
            <ItemsErrorPanel title="Work list unavailable" message={itemsQuery.error} />
          ) : initialError ? (
            <ItemsErrorPanel
              title="Could not load work"
              message={initialError}
              onRetry={() => void itemsQuery.refetch()}
            />
          ) : allPagesError ? (
            <ItemsErrorPanel
              title="Could not load all matching work"
              message={allPagesError}
              onRetry={() => {
                if (allPages.repeatedCursor) allPages.retry();
                else if (itemsQuery.isFetchNextPageError) void itemsQuery.fetchNextPage();
                else allPages.retry();
              }}
            />
          ) : loadingAll || (itemsQuery.isPending && items.length === 0) ? (
            <ListSkeleton label={loadingAll ? 'Loading all matching work' : 'Loading work'} />
          ) : items.length === 0 ? (
            <ItemsEmptyPanel
              filtered={emptyFiltered}
              bucket={personalBucket}
              canCreate={canCreate}
              onReset={resetAllFilters}
              onCreate={() => openCreate(undefined)}
            />
          ) : filteredItems.length === 0 ? (
            <ItemsEmptyPanel
              filtered
              canCreate={canCreate}
              onReset={resetAllFilters}
              onCreate={() => openCreate(undefined)}
            />
          ) : (
            <ItemsGroupedResults
              rows={filteredRows}
              groups={explorer.groups}
              context={queryContext}
              itemById={itemById}
              layout={layout}
              projects={projects}
              teams={teams}
              people={people}
              columns={columns}
              getRef={listGetRef}
              hideProject={!!projectId}
              hideTeam={!!teamId}
              selectedIds={selectedIds}
              canBulkEdit={canBulkEdit}
              onToggleSelect={toggleSelect}
              onOpen={(id) => onOpen(id)}
              transitioningId={boardPendingId}
              onTransition={(item, category) => void runBoardTransition(item, category)}
              refreshError={refreshError}
              onRetryRefresh={() => void itemsQuery.refetch()}
              nextPageError={nextPageError}
              onRetryNextPage={() => void itemsQuery.fetchNextPage()}
              showLoadMore={!needsAllPages && itemsQuery.hasNextPage}
              loadingMore={itemsQuery.isFetchingNextPage}
              onLoadMore={() => void itemsQuery.fetchNextPage()}
            />
          )}
        </div>
      </section>

      {itemId && (
        <WorkDetailPanel
          itemId={itemId}
          items={displayItems}
          projects={projects}
          products={products}
          teams={teams}
          people={people}
          onOpen={(id) => onOpen(id)}
          onClose={() => onOpen(null)}
          renderResources={renderResources}
          hasMoreProjects={Boolean(projectsQuery.hasNextPage)}
          loadingMoreProjects={projectsQuery.isFetchingNextPage}
          onLoadMoreProjects={() => void projectsQuery.fetchNextPage()}
          hasMoreProducts={Boolean(productsQuery.hasNextPage)}
          loadingMoreProducts={productsQuery.isFetchingNextPage}
          onLoadMoreProducts={() => void productsQuery.fetchNextPage()}
        />
      )}

      <CreateWorkDialog
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) setCreateDefaults(undefined);
        }}
        context={context}
        defaults={createDefaults}
        projects={projects}
        products={products}
        teams={teams}
        people={people}
        items={displayItems}
        hasMoreProjects={Boolean(projectsQuery.hasNextPage)}
        loadingMoreProjects={projectsQuery.isFetchingNextPage}
        onLoadMoreProjects={() => void projectsQuery.fetchNextPage()}
        hasMoreProducts={Boolean(productsQuery.hasNextPage)}
        loadingMoreProducts={productsQuery.isFetchingNextPage}
        onLoadMoreProducts={() => void productsQuery.fetchNextPage()}
        onCreated={(detail) => {
          setLiveMessage(`Created ${detail.key}.`);
          onOpen(detail.id);
        }}
      />

      {canBulkEdit && (
        <BulkEditDialog
          open={bulkOpen}
          onOpenChange={setBulkOpen}
          candidates={displayItems}
          projects={projects}
          teams={teams}
          people={people}
          selectedIds={selectedIds}
          onToggle={toggleSelect}
          onApply={applyBulkEdit}
        />
      )}
    </div>
  );
}

function parentIdsOf(items: readonly SummaryWithFacets[]): (string | null | undefined)[] {
  return items.map((item) => item.parentId);
}

export const ServerItems: React.FC<ServerItemsProps> = (props) => {
  const access = useAccess();
  const scope = useWorkScope();
  if (access.route('tasks') !== 'api') return <WorkUnavailable />;
  return (
    <ServerItemsApi
      key={`${scope.epoch}:${scope.orgId}:${scope.userId}`}
      {...props}
    />
  );
};
