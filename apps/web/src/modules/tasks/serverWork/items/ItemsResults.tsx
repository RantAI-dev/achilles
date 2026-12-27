import React from 'react';
import { Button } from '../../../../components/ui/button';
import { formatMutationError } from '../../../../api/errors';
import type { WorkItemSummary } from '../../../../api/clients/work/items';
import type { WorkProject } from '../../../../api/clients/work/contexts';
import type { TeamResponse } from '../../../../api/clients/teams';
import { GroupedResults } from '../../workQuery/ui';
import type { Grouping, QueryContext, QueryRow } from '../../workQuery/contract';
import type { OutlineReorder } from '../../workOutline';
import type { WorkRef } from './queries';
import type { ColumnPrefs, WorkLayout } from './types';
import type { PersonOption } from './people';
import type { SummaryWithFacets } from './rowModel';
import { rowsToItems } from './rowModel';
import { ItemsList } from './ItemsList';
import { ItemsOutline, type ItemsOutlineOptions } from './itemOutline';
import { ItemsBoard } from './ItemsBoard';
import { ItemsTimeline } from './ItemsTimeline';

export interface ItemsGroupedResultsProps {
  rows: readonly QueryRow[];
  groups: readonly Grouping[];
  context: QueryContext;
  itemById: ReadonlyMap<string, SummaryWithFacets>;
  layout: WorkLayout;
  projects: readonly WorkProject[];
  teams: readonly TeamResponse[];
  people: readonly PersonOption[];
  columns: ColumnPrefs;
  /** Set where the list reads as a tree of epics and their work. */
  outline?: ItemsOutlineOptions;
  getRef: (id: string | null | undefined) => WorkRef | undefined;
  hideProject?: boolean;
  hideTeam?: boolean;
  selectedIds: ReadonlySet<string>;
  canBulkEdit: boolean;
  onToggleSelect: (id: string, checked: boolean) => void;
  onOpen: (id: string) => void;
  transitioningId: string | null;
  onTransition: (item: WorkItemSummary, category: string) => void;
  reorder?: OutlineReorder;
  refreshError: unknown;
  onRetryRefresh: () => void;
  nextPageError: unknown;
  onRetryNextPage: () => void;
  showLoadMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}

export const ItemsGroupedResults: React.FC<ItemsGroupedResultsProps> = ({
  rows,
  groups,
  context,
  itemById,
  layout,
  projects,
  teams,
  people,
  columns,
  outline,
  getRef,
  hideProject,
  hideTeam,
  selectedIds,
  canBulkEdit,
  onToggleSelect,
  onOpen,
  transitioningId,
  onTransition,
  reorder,
  refreshError,
  onRetryRefresh,
  nextPageError,
  onRetryNextPage,
  showLoadMore,
  loadingMore,
  onLoadMore,
}) => (
  <>
    {refreshError ? (
      <div className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2">
        <span role="alert" className="min-w-0 flex-1">
          Could not refresh work. Showing the last loaded items.{' '}
          {formatMutationError(refreshError)}
        </span>
        <Button type="button" variant="outline" size="sm" onClick={onRetryRefresh} className="max-md:h-11">
          Retry refresh
        </Button>
      </div>
    ) : null}
    <div className="min-h-0 flex-1 space-y-5 overflow-y-auto pb-24 md:pb-4">
      <GroupedResults rows={[...rows]} groups={[...groups]} context={context}>
        {(groupRows, label) => {
          const groupItems = rowsToItems(groupRows, itemById);
          if (outline) {
            return (
              <ItemsOutline
                {...outline}
                items={groupItems}
                label={label || 'Work items'}
                grouped={groups.length > 0}
                projects={projects}
                hideProject={hideProject || groups.some((group) => group.field === 'project')}
                hideTeam={hideTeam || groups.some((group) => group.field === 'team')}
                teams={teams}
                people={people}
                columns={columns}
                getRef={getRef}
                onOpen={onOpen}
                selectedIds={canBulkEdit ? selectedIds : undefined}
                onToggleSelect={canBulkEdit ? onToggleSelect : undefined}
                reorder={reorder}
              />
            );
          }
          if (layout === 'List') {
            return (
              <ItemsList
                items={groupItems}
                projects={projects}
                teams={teams}
                people={people}
                columns={columns}
                getRef={getRef}
                hideProject={hideProject}
                hideTeam={hideTeam}
                onOpen={onOpen}
                caption={label || 'Work items'}
                selectedIds={canBulkEdit ? selectedIds : undefined}
                onToggleSelect={canBulkEdit ? onToggleSelect : undefined}
                reorder={reorder}
              />
            );
          }
          if (layout === 'Board') {
            return (
              <ItemsBoard
                items={groupItems}
                projects={projects}
                teams={teams}
                people={people}
                transitioningId={transitioningId}
                onOpen={onOpen}
                onTransition={onTransition}
                compact={groups.length > 0}
                selectedIds={canBulkEdit ? selectedIds : undefined}
                onToggleSelect={canBulkEdit ? onToggleSelect : undefined}
                reorder={reorder}
              />
            );
          }
          return (
            <ItemsTimeline
              items={groupItems}
              projects={projects}
              onOpen={onOpen}
              caption={label || 'Timeline'}
              scaleItems={rowsToItems(rows, itemById)}
              selectedIds={canBulkEdit ? selectedIds : undefined}
              onToggleSelect={canBulkEdit ? onToggleSelect : undefined}
            />
          );
        }}
      </GroupedResults>
      {nextPageError ? (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2">
          <span role="alert" className="min-w-0 flex-1">
            {formatMutationError(nextPageError)}
          </span>
          <Button type="button" variant="outline" size="sm" onClick={onRetryNextPage} className="max-md:h-11">
            Retry loading more
          </Button>
        </div>
      ) : null}
      {showLoadMore && !nextPageError ? (
        <div className="flex justify-center pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loadingMore}
            onClick={onLoadMore}
            className="max-md:h-11"
          >
            {loadingMore ? 'Loading more…' : 'Load more work'}
          </Button>
        </div>
      ) : null}
    </div>
  </>
);
