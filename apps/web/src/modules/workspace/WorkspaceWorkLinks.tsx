import React, { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, Link2, Unlink } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { formatMutationError, isApiError } from '../../api/errors';
import { createWorkItemsClient } from '../../api/clients/work/items';
import { createWorkResourcesClient } from '../../api/clients/work/resources';
import { useFeatureTransport } from '../../api/RuntimeProvider';
import { Button } from '../../components/ui/button';
import { useAchilles } from '../../store/AchillesContext';
import { canChangeWorkItem, canViewWorkItem } from '../tasks/connectedWork/itemRules';
import { useConnectedWork } from '../tasks/connectedWork/useConnectedWork';
import { useServerNavigation, useWorkQueryClient } from '../tasks/serverWork/navigation';
import { collectWorkPages } from '../tasks/serverWork/pages';

interface WorkspaceWorkRow {
  id: string;
  key?: string;
  title: string;
  relation: 'origin' | 'reference';
  linkId?: string;
  canDetach: boolean;
  canOpen: boolean;
}

function workspaceResourceType(kind: string | undefined): string {
  switch (kind) {
    case 'base':
    case 'file':
    case 'sheet':
    case 'slide':
    case 'form':
      return kind;
    default:
      return 'document';
  }
}

/** Backlinks from an open Workspace file to the Work items that reference or originate from it. */
export const WorkspaceWorkLinks: React.FC<{ assetId: string; kind?: string }> = ({
  assetId,
  kind,
}) => {
  const app = useAchilles();
  const access = useAccess();
  const { state, actions } = useConnectedWork();
  const transport = useFeatureTransport('tasks');
  const queryClient = useWorkQueryClient();
  const { scope, open } = useServerNavigation();
  const tasksRoute = access.route('tasks');
  const apiMode = tasksRoute === 'api';
  const demoMode = tasksRoute === 'demo' && app.isDemoMode;
  const resourceType = workspaceResourceType(kind);
  const resources = useMemo(() => createWorkResourcesClient(transport), [transport]);
  const items = useMemo(() => createWorkItemsClient(transport), [transport]);
  const [pendingLinkId, setPendingLinkId] = useState<string | null>(null);
  const [unlinkError, setUnlinkError] = useState('');

  const apiQuery = useQuery(
    {
      queryKey: ['work', scope, 'workspace-links', assetId, resourceType],
      queryFn: ({ signal }) =>
        collectWorkPages(
          (cursor) =>
            resources.reverseResourceLinks(
              {
                sourceModule: 'workspace',
                resourceType,
                resourceId: assetId,
                cursor,
              },
              signal,
            ),
          signal,
        ),
      enabled: apiMode && Boolean(assetId),
      retry: false,
    },
    queryClient,
  );

  const demoRows = useMemo<WorkspaceWorkRow[]>(() => {
    // An API Work door never mixes browser-local demo rows into the real reverse links.
    if (!demoMode) return [];
    const byId = new Map<string, WorkspaceWorkRow>();
    for (const task of app.tasks) {
      if (task.sourceModule === 'workspace' && task.sourceEntityId === assetId) {
        if (!canViewWorkItem(app.currentUser, task, app.projects, app.teams)) continue;
        byId.set(task.id, {
          id: task.id,
          key: task.key,
          title: task.title,
          relation: 'origin',
          canDetach: false,
          canOpen: true,
        });
      }
    }
    for (const link of state.itemLinks) {
      if (link.source.sourceModule !== 'workspace' && link.source.sourceModule !== 'base') {
        continue;
      }
      if (link.source.resourceId !== assetId) continue;
      const task = app.tasks.find((row) => row.id === link.itemId);
      if (!task || !canViewWorkItem(app.currentUser, task, app.projects, app.teams)) continue;
      if (byId.has(task.id)) continue;
      byId.set(task.id, {
        id: task.id,
        key: task.key,
        title: task.title,
        relation: link.relation === 'origin' ? 'origin' : 'reference',
        linkId: link.id,
        canDetach:
          link.relation === 'reference' &&
          canChangeWorkItem(app.currentUser, task, app.projects, app.teams),
        canOpen: true,
      });
    }
    return [...byId.values()].sort(
      (a, b) =>
        (a.key ?? a.title).localeCompare(b.key ?? b.title) || a.id.localeCompare(b.id),
    );
  }, [
    demoMode,
    app.tasks,
    app.currentUser,
    app.projects,
    app.teams,
    state.itemLinks,
    assetId,
  ]);

  const apiRows = useMemo<WorkspaceWorkRow[]>(() => {
    if (!apiMode || apiQuery.isError) return [];
    return (apiQuery.data ?? [])
      .map<WorkspaceWorkRow>((row) => ({
        id: row.itemId,
        key: row.itemKey ?? undefined,
        title: row.title,
        relation: row.relation === 'origin' ? 'origin' : 'reference',
        linkId: row.relation === 'reference' ? row.linkId ?? undefined : undefined,
        canDetach:
          row.relation === 'reference' && Boolean(row.linkId) && row.hasDetachAccess,
        canOpen: row.hasOpenAccess,
      }))
      .sort(
        (a, b) =>
          (a.key ?? a.title).localeCompare(b.key ?? b.title) || a.id.localeCompare(b.id),
      );
  }, [apiMode, apiQuery.data, apiQuery.isError]);

  const rows = apiMode ? apiRows : demoRows;

  const openRow = (row: WorkspaceWorkRow) => {
    if (!row.canOpen) return;
    if (apiMode) {
      open({ kind: 'item', id: row.id });
      return;
    }
    if (!app.tasks.some((task) => task.id === row.id)) return;
    app.navigateToEntity('tasks', row.id);
  };

  const unlinkRow = async (row: WorkspaceWorkRow) => {
    if (!row.canDetach || !row.linkId || pendingLinkId) return;
    if (!apiMode) {
      const error = actions.removeItemLink(row.linkId);
      if (error) app.showToast('Could not unlink work', error, 'info');
      return;
    }
    setPendingLinkId(row.linkId);
    setUnlinkError('');
    try {
      const detail = await items.getWorkItem(row.id);
      await resources.unlinkItemResourceLink(row.id, row.linkId, detail.version);
      await queryClient.invalidateQueries({ queryKey: ['work'] });
    } catch (caught) {
      if (isApiError(caught, 'conflict')) {
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        setUnlinkError(
          `${formatMutationError(caught)} Latest versions were loaded; try again.`,
        );
      } else {
        setUnlinkError(formatMutationError(caught));
      }
    } finally {
      setPendingLinkId(null);
    }
  };

  if (rows.length === 0) return null;

  return (
    <section
      aria-label="Linked work"
      className="shrink-0 border-b border-border bg-card px-4 py-2 sm:px-6"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Link2 className="h-3.5 w-3.5 text-primary" />
          Linked work
          <span className="tabular-nums text-muted-foreground">{rows.length}</span>
        </span>
        <div className="flex flex-wrap gap-1.5">
          {rows.map((row) => {
            const label = row.key ?? row.title;
            return (
              <span
                key={row.id}
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-background py-0.5 pl-1 pr-1 text-[11px]"
              >
                <button
                  type="button"
                  disabled={!row.canOpen}
                  onClick={() => openRow(row)}
                  aria-label={`Open ${label} in Work`}
                  className="inline-flex min-h-7 max-w-[16rem] items-center gap-1.5 rounded-full px-2 text-left font-medium text-foreground hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-sm:min-h-11 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <span className="shrink-0 tabular-nums text-muted-foreground">
                    {row.relation === 'origin' ? 'Source' : 'Linked'}
                  </span>
                  <span className="truncate">{label}</span>
                  <ArrowUpRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                </button>
                {row.canDetach && row.linkId && (
                  <button
                    type="button"
                    disabled={pendingLinkId === row.linkId}
                    onClick={() => void unlinkRow(row)}
                    aria-label={`Unlink ${label}`}
                    title="Unlink reference (keeps the item and the file)"
                    className="grid h-7 w-7 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-sm:h-11 max-sm:w-11 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <Unlink className="h-3 w-3" />
                  </button>
                )}
              </span>
            );
          })}
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto h-8 max-sm:h-11"
          onClick={() => {
            if (apiMode) open({ kind: 'my' });
            else app.navigateToEntity('tasks');
          }}
        >
          Work
          <ArrowUpRight className="h-3.5 w-3.5" />
        </Button>
      </div>
      {unlinkError && (
        <p role="alert" className="mt-1.5 text-xs text-destructive">
          {unlinkError}
        </p>
      )}
    </section>
  );
};
