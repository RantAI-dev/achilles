import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDirectory } from '../../../../api/queries/useContacts';
import { useTeams } from '../../../../api/queries/useTeams';
import { formatMutationError } from '../../../../api/errors';
import type { WorkItemDetail, SavedWorkView } from '../../../../api/clients/work/items';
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
  useWorkScope,
  isGuestUser,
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
import { buildQueryData, parentIdsOf, rowsToItems, type SummaryWithFacets } from './rowModel';
import {
  decodeSavedView,
  groupFromExplorer,
  groupingForWorkGroup,
} from './savedViewModel';
import { inPersonalBucket } from '../personal';
import type { TasksFilter } from '../../../../store/types';
import { useAllPages } from './useAllPages';
import {
  DEFAULT_COLUMNS,
  DEFAULT_FILTERS,
  activeFilterCount,
  hasActiveFilters,
  type ColumnPrefs,
  type CreateDefaults,
  type WorkFilterState,
  type WorkGroup,
  type WorkLayout,
  type WorkSort,
} from './types';
import { ItemsToolbar } from './ItemsToolbar';
import { ItemsGroupedResults } from './ItemsResults';
import { ItemsEmptyPanel, ItemsErrorPanel, WorkUnavailable } from './ItemsStatePanels';
import { ListSkeleton } from './ItemBits';
import { CreateWorkDialog } from './CreateWorkDialog';
import { buildOutline, foldableItems, OutlineToggleAll, useOutlineFold } from '../../workOutline';
import { outlineSource } from './itemOutline';
import { useItemMutations } from './useItemMutations';
import { useRankQueue } from './useRankQueue';
import { reorderDisabledReason } from '../../manualOrder';
import { WorkDetailPanel } from './WorkDetailPanel';
import { BulkEditDialog } from './BulkEditDialog';
import { SavedViewsControls } from './SavedViewsControls';
import { useUnknownName } from '../unknownName';

/** Rows a list across projects loads on its own before it asks. */
const TREE_FILL = 500;

export interface ServerItemsProps {
  projectId?: string;
  productId?: string;
  teamId?: string;
  openOnly?: boolean;
  backlog?: boolean;
  itemId?: string;
  onOpen: (itemId: string | null) => void;
  mine?: boolean;
  personalBucket?: TasksFilter;
  renderResources?: (item: WorkItemDetail, people?: readonly PersonOption[]) => React.ReactNode;
  renderDetailResources?: (item: WorkItemDetail, people: readonly PersonOption[], children: React.ReactNode) => React.ReactNode;
}

function ServerItemsApi(props: ServerItemsProps) {
  const { projectId, productId, teamId, itemId, mine = false, onOpen, renderResources, renderDetailResources } = props;
  const app = useAchilles();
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
  const [sort, setSort] = useState<WorkSort>(props.backlog ? 'Manual order' : 'Due date');
  const [columns, setColumns] = useState<ColumnPrefs>({ ...DEFAULT_COLUMNS });
  const [explorer, setExplorer] = useState<Explorer>(() => emptyExplorer());
  const [loadAllRequested, setLoadAllRequested] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkOpen, setBulkOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createDefaults, setCreateDefaults] = useState<CreateDefaults | undefined>(undefined);
  const [liveMessage, setLiveMessage] = useState('');

  const today = localDay();
  const listFilters = useMemo(() =>
    openOnly && !filters.category ? { ...filters, category: 'open' } : filters,
  [openOnly, filters]);
  const itemsQuery = useWorkItemsList(context, listFilters, sort);
  const serverItems = useMemo<SummaryWithFacets[]>(
    () =>
      flattenPages<SummaryWithFacets>(itemsQuery.data?.pages ?? []).filter(
        (item) => (!personalBucket || inPersonalBucket(item, personalBucket, today))
          && (!((openOnly && !filters.category) || filters.category === 'open') ||
              (item.typeKey !== 'epic' && ['backlog', 'todo', 'in_progress', 'in_review'].includes(item.category))),
      ),
    [itemsQuery.data, filters.category, openOnly, personalBucket, today],
  );
  const resetKey = useMemo(
    () =>
      JSON.stringify({
        projectId,
        productId,
        teamId,
        mine,
        personalBucket,
        openOnly,
        filters: listFilters,
        sort,
      }),
    [projectId, productId, teamId, mine, personalBucket, openOnly, listFilters, sort],
  );
  const isManualOrder = sort === 'Manual order' && explorer.order.length === 0;
  const serverIds = useMemo(() => serverItems.map((item) => item.id), [serverItems]);
  const { rankError, enqueueMove, orderedItems } = useRankQueue({
    serverIds,
    isManualOrder,
    queryKey: resetKey,
    isFetching: itemsQuery.isFetching,
    announce: setLiveMessage,
  });
  const items = useMemo(() => orderedItems(serverItems), [orderedItems, serverItems]);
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
  const unknownName = useUnknownName();
  const isGuest = isGuestUser(app.currentUser.orgRole);
  const canCreate = !isGuest;
  const canBulkEdit = !isGuest;

  const queryData = useMemo(
    () =>
      buildQueryData(
        items,
        { projects, products, teams, people, unknownName },
        app.currentUser.id,
        today,
      ),
    [items, projects, products, teams, people, unknownName, app.currentUser.id, today],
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

  const contextKey = `${projectId ?? ''}|${productId ?? ''}|${teamId ?? ''}|${personalBucket ?? mine}|${openOnly}`;
  // Work reads as a tree, except in lists of what is due or still open, where the date leads.
  const outline = layout === 'List' && !mine && !personalBucket && !openOnly;
  const outlineFold = useOutlineFold(`${contextKey}|${app.currentUser.id}`);
  const needsAllPages =
    (outline && !!projectId) || hasCriteria(explorer) || layout !== 'List' || !!personalBucket || !!openOnly || loadAllRequested;
  // A project loads whole, since a child may sit on a later page. Work across projects has no such
  // bound, so it fills up to a limit and leaves the rest to "Load more work".
  const fills = outline && !needsAllPages && items.length < TREE_FILL;
  const allPages = useAllPages(itemsQuery, needsAllPages || fills, resetKey);
  const allPagesComplete =
    Boolean(itemsQuery.data) &&
    !itemsQuery.hasNextPage &&
    !itemsQuery.isFetchingNextPage;
  const allPagesError = allPages.repeatedCursor
    ? 'A work page repeated while loading. Results stay hidden until loading can continue safely.'
    : needsAllPages
      ? itemsQuery.isFetchNextPageError ||
          (itemsQuery.isError && itemsQuery.hasNextPage && items.length > 0)
        ? formatMutationError(itemsQuery.error)
        : null
    : null;
  const filling = fills && itemsQuery.hasNextPage && !itemsQuery.isFetchNextPageError;
  // Once shown complete, a refresh that adds a page fetches it without hiding the list.
  const readyKey = `${needsAllPages}|${resetKey}`;
  const complete = needsAllPages ? allPagesComplete : !filling;
  const shownRef = useRef('');
  if (complete && itemsQuery.data) shownRef.current = readyKey;
  const displayReady = !allPagesError && (complete || shownRef.current === readyKey);

  const selectedCount = selectedIds.size;
  const advancedActive = hasCriteria(explorer);
  const displayGroup = groupFromExplorer(explorer.groups);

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

  const { boardError, boardPendingId, runBoardTransition, applyBulkEdit } = useItemMutations({
    isGuest,
    items: filteredItems,
    selectedIds,
    clearSelection: () => setSelectedIds(new Set()),
    announce: setLiveMessage,
    bulkOpen,
  });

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
    (needsAllPages || filling) &&
    !displayReady &&
    !initialError &&
    !allPagesError &&
    !refusedList;

  const displayItems = displayReady && !refusedList ? filteredItems : [];
  const isArchivedProject = Boolean(
    projectId && projects.find((project) => project.id === projectId)?.state === 'archived',
  );
  const reorderReason = reorderDisabledReason({
    sort,
    hasFilter: emptyFiltered,
    canEdit: !isGuest,
    hasExplorerOrder: explorer.order.length > 0,
    isGrouped: explorer.groups.length > 0,
    hasMorePages: Boolean(itemsQuery.hasNextPage),
    isSubsetView: Boolean(mine || personalBucket || openOnly),
    isArchivedProject,
  });
  const reorder = useMemo(
    () =>
      isManualOrder
        ? { enabled: !reorderReason, disabledReason: reorderReason, onMove: enqueueMove }
        : undefined,
    [isManualOrder, reorderReason, enqueueMove],
  );

  return (
    <div className="relative flex h-full min-h-0 w-full min-w-0 text-foreground">
      <section
        className={cn(
          'flex min-h-0 min-w-0 flex-1 flex-col gap-3 px-4 pt-3 md:px-6 md:pt-4',
          itemId && 'max-xl:hidden',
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
          countPending={!displayReady}
          canCreate={canCreate}
          onNewWork={() => openCreate(undefined)}
          projects={projects}
          products={products}
          teams={teams}
          people={people}
          observedTypeKeys={observedTypeKeys}
          toggleAll={outline && !emptyFiltered && explorer.groups.length === 0 && (
            <OutlineToggleAll
              fold={outlineFold}
              items={foldableItems(buildOutline(items.map(outlineSource)))}
              compact={!!projectId || !!productId || !!teamId}
              className="ml-auto max-md:h-11"
            />
          )}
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
        {(boardError || rankError) && (
          <p
            role="alert"
            className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-3 py-2 text-xs text-[var(--ce-text)]"
          >
            {boardError || rankError}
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
              outline={outline ? {
                fold: outlineFold,
                filtered: emptyFiltered,
                pool: items,
                partial: itemsQuery.hasNextPage,
                onAdd: canCreate ? openCreate : undefined,
              } : undefined}
              getRef={listGetRef}
              hideProject={!!projectId}
              hideTeam={!!teamId}
              selectedIds={selectedIds}
              canBulkEdit={canBulkEdit}
              onToggleSelect={toggleSelect}
              onOpen={(id) => onOpen(id)}
              transitioningId={boardPendingId}
              onTransition={(item, category) => void runBoardTransition(item, category)}
              reorder={reorder}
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
          renderDetailResources={renderDetailResources}
          hasMoreProjects={Boolean(projectsQuery.hasNextPage)}
          loadingMoreProjects={projectsQuery.isFetchingNextPage}
          projectsLoadMoreError={projectsQuery.isFetchNextPageError ? projectsQuery.error : null}
          onLoadMoreProjects={() => void projectsQuery.fetchNextPage()}
          hasMoreProducts={Boolean(productsQuery.hasNextPage)}
          loadingMoreProducts={productsQuery.isFetchingNextPage}
          productsLoadMoreError={productsQuery.isFetchNextPageError ? productsQuery.error : null}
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
        projectsLoadMoreError={projectsQuery.isFetchNextPageError ? projectsQuery.error : null}
        onLoadMoreProjects={() => void projectsQuery.fetchNextPage()}
        hasMoreProducts={Boolean(productsQuery.hasNextPage)}
        loadingMoreProducts={productsQuery.isFetchingNextPage}
        productsLoadMoreError={productsQuery.isFetchNextPageError ? productsQuery.error : null}
        onLoadMoreProducts={() => void productsQuery.fetchNextPage()}
        onOpenWork={(id) => onOpen(id)}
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
