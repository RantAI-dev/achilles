import React, { useEffect } from 'react';
import { Lock } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { formatMutationError, isApiError } from '../../../../api/errors';
import type { WorkItemDetail, WorkItemSummary } from '../../../../api/clients/work/items';
import type { WorkProduct, WorkProject } from '../../../../api/clients/work/contexts';
import type { TeamResponse } from '../../../../api/clients/teams';
import { useWorkItemDetail, useResolvedWorkRefs } from './queries';
import { isWorkRefused, useWorkQueryClient, useWorkScope, workKeys } from './api';
import { DetailSkeleton } from './ItemBits';
import { projectName } from './grouping';
import type { PersonOption } from './people';
import { WorkDrawer } from '../../workDetail/WorkDrawer';
import { WorkDetailBody } from './WorkDetailBody';

export interface WorkDetailPanelProps {
  itemId: string;
  items: readonly WorkItemSummary[];
  projects: readonly WorkProject[];
  products: readonly WorkProduct[];
  teams: readonly TeamResponse[];
  people: readonly PersonOption[];
  onOpen: (id: string) => void;
  onClose: () => void;
  renderResources?: (item: WorkItemDetail, people?: readonly PersonOption[]) => React.ReactNode;
  renderDetailResources?: (
    item: WorkItemDetail,
    people: readonly PersonOption[],
    children: React.ReactNode,
  ) => React.ReactNode;
  hasMoreProjects: boolean;
  loadingMoreProjects: boolean;
  projectsLoadMoreError?: unknown;
  onLoadMoreProjects: () => void;
  hasMoreProducts: boolean;
  loadingMoreProducts: boolean;
  productsLoadMoreError?: unknown;
  onLoadMoreProducts: () => void;
}

export const WorkDetailPanel: React.FC<WorkDetailPanelProps> = ({
  itemId,
  items,
  projects,
  products,
  teams,
  people,
  onOpen,
  onClose,
  renderResources,
  renderDetailResources,
  hasMoreProjects,
  loadingMoreProjects,
  projectsLoadMoreError,
  onLoadMoreProjects,
  hasMoreProducts,
  loadingMoreProducts,
  productsLoadMoreError,
  onLoadMoreProducts,
}) => {
  const detailQuery = useWorkItemDetail(itemId);
  const queryClient = useWorkQueryClient();
  const scope = useWorkScope();
  const refused = detailQuery.isError && isWorkRefused(detailQuery.error);
  const detail = refused ? undefined : detailQuery.data;
  // Losing one item means the cached lists may still name it, so read them again.
  useEffect(() => {
    if (refused) void queryClient.invalidateQueries({ queryKey: [...workKeys.root(scope), 'items', 'list'] });
  }, [refused, queryClient, scope]);
  const referenceIds = detail
    ? [
        detail.parentId,
        ...detail.childIds,
        ...detail.blockedByIds,
        ...detail.blockingIds,
        ...detail.relatedIds,
        detail.duplicateOfId,
      ]
    : [];
  const getRef = useResolvedWorkRefs(referenceIds, items);

  const project =
    detail?.projectId !== null && detail?.projectId !== undefined
      ? projects.find((row) => row.id === detail.projectId)
      : undefined;
  const refusedMessage =
    isApiError(detailQuery.error) && detailQuery.error.status === 401
      ? 'Session ended. Sign in again.'
      : 'This work item is not available.';

  return (
    <WorkDrawer
      label={detail ? `${detail.key} details` : 'Work item details'}
      project={project && { name: projectName({ projects }, detail?.projectId), color: project.color }}
      itemKey={detail?.key ?? 'Work'}
      onClose={onClose}
    >
      {refused ? (
        <div className="flex h-full flex-col items-center justify-center gap-3 py-16 text-center">
          <span
            className="grid h-10 w-10 place-items-center rounded-full bg-muted text-fg-3"
            aria-hidden="true"
          >
            <Lock className="h-4 w-4" />
          </span>
          <h2 className="text-base font-semibold text-foreground">Work item unavailable</h2>
          <p role="alert" className="max-w-sm text-sm text-fg-2">
            {refusedMessage}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={onClose} className="max-md:h-11">
            Back to work
          </Button>
        </div>
      ) : detailQuery.isPending && !detail ? (
        <div className="pt-4">
          <DetailSkeleton />
        </div>
      ) : detailQuery.isError && !detail ? (
        <div className="space-y-3 py-10">
          <h2 className="text-base font-semibold text-foreground">Could not load this work</h2>
          <p role="alert" className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-3 py-2 text-xs text-[var(--ce-text)]">
            {formatMutationError(detailQuery.error)}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void detailQuery.refetch()}
              className="max-md:h-11"
            >
              Retry
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={onClose} className="max-md:h-11">
              Back to work
            </Button>
          </div>
        </div>
      ) : detail ? (
        <>
          {detailQuery.isError && (
            <div className="mt-3 space-y-2">
              <p
                role="alert"
                className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-3 py-2 text-xs text-[var(--ce-text)]"
              >
                Could not refresh this work. {formatMutationError(detailQuery.error)}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void detailQuery.refetch()}
                className="max-md:h-11"
              >
                Retry refresh
              </Button>
            </div>
          )}
          <WorkDetailBody
            key={detail.id}
            detail={detail}
            items={items}
            projects={projects}
            products={products}
            teams={teams}
            people={people}
            getRef={getRef}
            onOpen={onOpen}
            renderResources={renderResources}
            renderDetailResources={renderDetailResources}
            hasMoreProjects={hasMoreProjects}
            loadingMoreProjects={loadingMoreProjects}
            projectsLoadMoreError={projectsLoadMoreError}
            onLoadMoreProjects={onLoadMoreProjects}
            hasMoreProducts={hasMoreProducts}
            loadingMoreProducts={loadingMoreProducts}
            productsLoadMoreError={productsLoadMoreError}
            onLoadMoreProducts={onLoadMoreProducts}
          />
        </>
      ) : null}
    </WorkDrawer>
  );
};
