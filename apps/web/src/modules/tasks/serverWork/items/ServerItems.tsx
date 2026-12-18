import React, { useMemo, useState } from 'react';
import { Button } from '../../../../components/ui/button';
import { useDirectory } from '../../../../api/queries/useContacts';
import { useTeams } from '../../../../api/queries/useTeams';
import { formatMutationError } from '../../../../api/errors';
import type { WorkItemDetail, WorkItemSummary } from '../../../../api/clients/work/items';
import type { WorkProduct, WorkProject } from '../../../../api/clients/work/contexts';
import type { TeamResponse } from '../../../../api/clients/teams';
import { useAchilles } from '../../../../store/AchillesContext';
import { cn } from '../../../../lib/cn';
import { useAccess } from '../../../../api/AccessProvider';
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
import { groupSummaries } from './grouping';
import { statusLabel } from './labels';
import {
  DEFAULT_COLUMNS,
  DEFAULT_FILTERS,
  hasActiveFilters,
  type ColumnPrefs,
  type CreateDefaults,
  type WorkFilterState,
  type WorkGroup,
  type WorkLayout,
  type WorkSort,
} from './types';
import { ItemsToolbar } from './ItemsToolbar';
import { ItemsList } from './ItemsList';
import { ItemsBoard } from './ItemsBoard';
import { ListSkeleton } from './ItemBits';
import { CreateWorkDialog } from './CreateWorkDialog';
import { WorkDetailPanel } from './WorkDetailPanel';

export interface ServerItemsProps {
  projectId?: string;
  productId?: string;
  teamId?: string;
  openOnly?: boolean;
  itemId?: string;
  onOpen: (itemId: string | null) => void;
  mine?: boolean;
  renderResources?: (item: WorkItemDetail) => React.ReactNode;
}

function WorkUnavailable() {
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col items-center justify-center gap-2 bg-background px-6 text-center">
      <h1 className="text-base font-semibold text-foreground">Work is not available</h1>
      <p className="max-w-sm text-sm text-fg-2">
        This editor only runs against the connected Work API.
      </p>
    </div>
  );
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

  const context = useMemo(
    () => ({ projectId, productId, teamId, mine }),
    [projectId, productId, teamId, mine],
  );
  const [filters, setFilters] = useState<WorkFilterState>(() => ({ ...DEFAULT_FILTERS, category: props.openOnly ? 'open' : '' }));
  const [layout, setLayout] = useState<WorkLayout>('List');
  const [sort, setSort] = useState<WorkSort>('Due date');
  const [group, setGroup] = useState<WorkGroup>('');
  const [columns, setColumns] = useState<ColumnPrefs>({ ...DEFAULT_COLUMNS });
  const [createOpen, setCreateOpen] = useState(false);
  const [createDefaults, setCreateDefaults] = useState<CreateDefaults | undefined>(undefined);
  const [liveMessage, setLiveMessage] = useState('');
  const [boardError, setBoardError] = useState('');
  const [boardPendingId, setBoardPendingId] = useState<string | null>(null);

  const itemsQuery = useWorkItemsList(context, filters, sort);
  const items = useMemo<WorkItemSummary[]>(
    () => flattenPages<WorkItemSummary>(itemsQuery.data?.pages ?? [])
      .filter(item => filters.category !== 'open' || item.typeKey !== 'epic'),
    [itemsQuery.data, filters.category],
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
  const listGetRef = useResolvedWorkRefs(
    items.map((item) => item.parentId),
    items,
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

  const groups = useMemo(
    () =>
      groupSummaries(items, group, {
        projects,
        products,
        teams,
        people,
      }),
    [items, group, projects, products, teams, people],
  );

  const refusedList = Boolean(itemsQuery.error && isWorkRefused(itemsQuery.error));
  const initialError =
    itemsQuery.isError && items.length === 0 && !refusedList ? itemsQuery.error : null;
  const refreshError =
    itemsQuery.isError && items.length > 0 && !itemsQuery.isFetchNextPageError && !refusedList
      ? itemsQuery.error
      : null;
  const nextPageError =
    itemsQuery.isFetchNextPageError && !refusedList ? itemsQuery.error : null;
  const filtersActive = hasActiveFilters(filters);

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 text-foreground">
      <section
        className={cn(
          'flex min-h-0 min-w-0 flex-1 flex-col gap-3',
          itemId && 'max-md:hidden',
        )}
      >
        <ItemsToolbar
          filters={filters}
          onFiltersChange={setFilters}
          context={context}
          layout={layout}
          onLayoutChange={setLayout}
          sort={sort}
          onSortChange={setSort}
          group={group}
          onGroupChange={setGroup}
          columns={columns}
          onColumnsChange={setColumns}
          count={items.length}
          canCreate={canCreate}
          onNewWork={() => openCreate(undefined)}
          projects={projects}
          products={products}
          teams={teams}
          people={people}
          observedTypeKeys={observedTypeKeys}
        />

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
            <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border py-14 text-center">
              <h2 className="text-base font-semibold text-foreground">Work list unavailable</h2>
              <p role="alert" className="max-w-sm text-sm text-fg-2">
                {formatMutationError(itemsQuery.error)}
              </p>
            </div>
          ) : initialError ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border py-14 text-center">
              <h2 className="text-base font-semibold text-foreground">Could not load work</h2>
              <p role="alert" className="max-w-md text-sm text-fg-2">
                {formatMutationError(initialError)}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void itemsQuery.refetch()}
                className="max-md:h-11"
              >
                Retry
              </Button>
            </div>
          ) : itemsQuery.isPending && items.length === 0 ? (
            <ListSkeleton />
          ) : items.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border py-14 text-center">
              <p className="text-sm font-medium text-foreground">
                {filtersActive ? 'No work matches this view.' : 'No work here yet.'}
              </p>
              <p className="max-w-sm text-xs text-fg-3">
                {filtersActive
                  ? 'Active filters stay visible above. Reset filters to widen the list.'
                  : canCreate
                    ? 'Create a work item to get started.'
                    : 'No work is available to you in this view.'}
              </p>
              <div className="flex flex-wrap justify-center gap-2">
                {filtersActive ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={resetFilters}
                    className="max-md:h-11"
                  >
                    Reset filters
                  </Button>
                ) : null}
                {canCreate && (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => openCreate(undefined)}
                    className="max-md:h-11"
                  >
                    Create work
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <>
              {refreshError && (
                <div className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2">
                  <span role="alert" className="min-w-0 flex-1">
                    Could not refresh work. Showing the last loaded items.{' '}
                    {formatMutationError(refreshError)}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void itemsQuery.refetch()}
                    className="max-md:h-11"
                  >
                    Retry refresh
                  </Button>
                </div>
              )}
              <div className="min-h-0 flex-1 space-y-5 overflow-y-auto pb-4">
                {groups.map((workGroup) => (
                  <section
                    key={workGroup.key || 'all'}
                    aria-label={workGroup.label || 'All work'}
                    className="space-y-2"
                  >
                    {workGroup.label && (
                      <h2 className="flex items-baseline gap-2 text-[13px] font-semibold text-foreground">
                        {workGroup.label}
                        <span className="text-[11px] font-normal tabular-nums text-fg-3">
                          {workGroup.items.length}
                        </span>
                      </h2>
                    )}
                    {layout === 'List' ? (
                      <ItemsList
                        items={workGroup.items}
                        projects={projects}
                        teams={teams}
                        people={people}
                        columns={columns}
                        getRef={listGetRef}
                        onOpen={(id) => onOpen(id)}
                        caption={workGroup.label || 'Work items'}
                      />
                    ) : (
                      <ItemsBoard
                        items={workGroup.items}
                        projects={projects}
                        teams={teams}
                        people={people}
                        transitioningId={boardPendingId}
                        onOpen={(id) => onOpen(id)}
                        onTransition={(item, category) => void runBoardTransition(item, category)}
                      />
                    )}
                  </section>
                ))}
                {nextPageError && (
                  <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2">
                    <span role="alert" className="min-w-0 flex-1">
                      {formatMutationError(nextPageError)}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void itemsQuery.fetchNextPage()}
                      className="max-md:h-11"
                    >
                      Retry loading more
                    </Button>
                  </div>
                )}
                {itemsQuery.hasNextPage && !nextPageError && (
                  <div className="flex justify-center pt-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={itemsQuery.isFetchingNextPage}
                      onClick={() => void itemsQuery.fetchNextPage()}
                      className="max-md:h-11"
                    >
                      {itemsQuery.isFetchingNextPage ? 'Loading more…' : 'Load more work'}
                    </Button>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </section>

      {itemId && (
        <WorkDetailPanel
          itemId={itemId}
          items={items}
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
        items={items}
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
