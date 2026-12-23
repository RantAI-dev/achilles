import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, Link2, Lock, Unlink } from 'lucide-react';
import { formatMutationError, isApiError, isRefused } from '../../../../api/errors';
import {
  createWorkResourcesClient,
  type ItemResourceLinkResponse,
  type ResourceRef,
} from '../../../../api/clients/work/resources';
import type { WorkItemDetail } from '../../../../api/clients/work/items';
import { useFeatureTransport } from '../../../../api/RuntimeProvider';
import { useAccess } from '../../../../api/AccessProvider';
import { Button } from '../../../../components/ui/button';
import { cn } from '../../../../lib/cn';
import { useAchilles } from '../../../../store/AchillesContext';
import { useServerNavigation, useWorkQueryClient } from '../navigation';
import { collectWorkPages } from '../pages';
import { resolveSourceOpenTarget, sourceModuleAccessible } from '../../workCommands/sourceNavigation';

export interface ServerItemResourcesProps {
  item: WorkItemDetail;
}

const SOURCE_MODULE_LABELS: Record<string, string> = {
  chat: 'Chat',
  meetings: 'Meetings',
  workspace: 'Workspace',
  mail: 'Mail',
  base: 'Base',
  calendar: 'Calendar',
};

const PART_LABELS: Record<string, string> = {
  message: 'message',
  action_item: 'action item',
  thread: 'thread',
  block: 'block',
  attachment: 'attachment',
  comment: 'comment',
  record: 'record',
};

export function sourceLabel(source: ResourceRef | null | undefined): string {
  if (!source) return 'Resource';
  const module = SOURCE_MODULE_LABELS[source.sourceModule] ?? source.sourceModule;
  if (source.partType) {
    return `${module} · ${PART_LABELS[source.partType] ?? source.partType}`;
  }
  return `${module} · ${source.resourceType}`;
}

function canDetach(row: ItemResourceLinkResponse): boolean {
  return (
    row.relation === 'reference' &&
    Boolean(row.linkId) &&
    row.hasDetachAccess &&
    row.capabilities.hasDetachAccess &&
    !row.restricted
  );
}

export const ServerItemResources: React.FC<ServerItemResourcesProps> = ({ item }) => {
  const app = useAchilles();
  const access = useAccess();
  const client = createWorkResourcesClient(useFeatureTransport('tasks'));
  const { scope } = useServerNavigation();
  const queryClient = useWorkQueryClient();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const linksQuery = useQuery(
    {
      queryKey: ['work', scope, 'item-resources', item.id, item.version],
      queryFn: ({ signal }) =>
        collectWorkPages(
          (cursor) => client.listItemResourceLinks(item.id, { cursor }, signal),
          signal,
        ),
      retry: false,
    },
    queryClient,
  );
  const rows = linksQuery.data ?? [];
  const refused = linksQuery.isError && isRefused(linksQuery.error);

  const unlink = async (row: ItemResourceLinkResponse) => {
    if (!canDetach(row) || !row.linkId || pendingId) return;
    setError('');
    setNotice('');
    setPendingId(row.linkId);
    try {
      await client.unlinkItemResourceLink(item.id, row.linkId, row.itemVersion);
      await queryClient.invalidateQueries({ queryKey: ['work'] });
      setNotice('Reference removed. The work item and the source are unchanged.');
    } catch (caught) {
      if (isApiError(caught, 'conflict')) {
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        setError(
          `${formatMutationError(caught)} Latest versions were loaded; review and try again.`,
        );
      } else {
        setError(formatMutationError(caught));
      }
    } finally {
      setPendingId(null);
    }
  };

  if (linksQuery.isPending) {
    return (
      <p role="status" className="text-[13px] text-fg-3">
        Loading linked resources…
      </p>
    );
  }
  if (linksQuery.isError) {
    if (refused) {
      return (
        <p role="status" className="text-[13px] text-fg-3">
          Linked resources are not available.
        </p>
      );
    }
    return (
      <div className="space-y-2">
        <p
          role="alert"
          className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
        >
          {formatMutationError(linksQuery.error)}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void linksQuery.refetch()}
          className="max-md:h-11"
        >
          Retry
        </Button>
      </div>
    );
  }
  if (rows.length === 0) {
    return <p className="text-[13px] text-fg-3">No linked resources.</p>;
  }

  return (
    <div className="space-y-2">
      <ul className="flex flex-col gap-1.5">
        {rows.map((row, index) => {
          if (row.restricted || !row.source) {
            return (
              <li
                key={`restricted-${index}`}
                className="flex items-start gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-2 text-[13px]"
              >
                <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
                <div className="min-w-0">
                  <p className="font-medium text-foreground">Restricted source</p>
                  <p className="text-xs text-fg-3">
                    You don't have access to this origin source.
                  </p>
                </div>
              </li>
            );
          }
          const title = row.title ?? 'Untitled resource';
          const label = sourceLabel(row.source);
          const target = resolveSourceOpenTarget(row.source, app);
          const targetAccessible = sourceModuleAccessible(target, access);
          const openable = Boolean(
            target &&
              row.hasOpenAccess &&
              targetAccessible &&
              target.kind !== 'unavailable' &&
              target.open,
          );
          const unavailable = Boolean(
            target &&
              row.hasOpenAccess &&
              targetAccessible &&
              target.kind === 'unavailable',
          );
          const detachable = canDetach(row);
          return (
            <li
              key={row.id ?? row.linkId ?? `${row.relation}-${index}`}
              className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-background px-2.5 py-2 text-[13px]"
            >
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 text-xs text-fg-3">
                  <Link2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>{row.relation === 'origin' ? 'Source' : 'Linked'}</span>
                  <span aria-hidden="true">·</span>
                  <span>{label}</span>
                </span>
                <span className="block truncate font-medium text-foreground">{title}</span>
              </span>
              {openable && target && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`${target.label} ${title}`}
                  title={target.detail}
                  onClick={() => target.open?.()}
                  className="max-md:h-11"
                >
                  <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                  {target.label}
                </Button>
              )}
              {unavailable && target && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled
                  aria-label={`${target.label} ${title}`}
                  title={target.detail}
                  className="max-md:h-11"
                >
                  {target.label}
                </Button>
              )}
              {detachable && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`Unlink ${title}`}
                  title="Unlink reference (keeps the work item and the source)"
                  disabled={pendingId === row.linkId}
                  onClick={() => void unlink(row)}
                  className={cn('max-md:h-11')}
                >
                  <Unlink className="h-3.5 w-3.5" aria-hidden="true" />
                  Unlink
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {error && (
        <p
          role="alert"
          className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
        >
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-xs text-fg-2">
          {notice}
        </p>
      )}
    </div>
  );
};
