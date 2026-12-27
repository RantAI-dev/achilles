import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, Link2, Unlink } from 'lucide-react';
import { getAsset, type AssetResponse } from '../../../../api/clients/workspace';
import { formatMutationError, isApiError, isRefused } from '../../../../api/errors';
import {
  createWorkResourcesClient,
  type ItemResourceLinkResponse,
  type ResourceRef,
} from '../../../../api/clients/work/resources';
import type { WorkItemDetail } from '../../../../api/clients/work/items';
import { useAccess } from '../../../../api/AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../../../../api/RuntimeProvider';
import {
  invalidateAssetReads,
  useWorkspaceQueryClient,
  workspaceKeys,
} from '../../../../api/queries/workspaceKeys';
import { Button } from '../../../../components/ui/button';
import { cn } from '../../../../lib/cn';
import { useAchilles } from '../../../../store/AchillesContext';
import { AttachMenuButton } from '../../attachments/AttachMenuButton';
import { DriveFilePickerDialog } from '../../attachments/DriveFilePickerDialog';
import { FilePreviewDialog } from '../../attachments/FilePreviewDialog';
import { ItemFileRow, LockedResourceRow } from '../../attachments/ItemFileRow';
import {
  ItemUploadDialog,
  ItemUploadProgressList,
  useItemFileUploads,
} from '../../attachments/ItemUploadManager';
import { useLinkedWorkspaceAssets } from '../../attachments/useLinkedWorkspaceAssets';
import {
  formatShareOutcome,
  isWorkspaceFile,
  resolveWorkRecipients,
  shareAssetWithWorkPeople,
  workItemResourceRef,
  type WorkPerson,
} from '../../attachments/workPeople';
import { resolveSourceOpenTarget, sourceModuleAccessible } from '../../workCommands/sourceNavigation';
import { isGuestUser } from '../items/api';
import type { PersonOption } from '../items/people';
import { useServerNavigation, useWorkQueryClient } from '../navigation';
import { collectWorkPages } from '../pages';

export interface ServerItemResourcesProps {
  item: WorkItemDetail;
  people?: readonly PersonOption[];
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

function hasDroppedFiles(event: React.DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

export const ServerItemResources: React.FC<ServerItemResourcesProps> = ({ item, people }) => {
  const app = useAchilles();
  const access = useAccess();
  const tasksTransport = useFeatureTransport('tasks');
  const workspaceTransport = useFeatureTransport('workspace');
  const epoch = useSessionEpoch();
  const workspaceQueryClient = useWorkspaceQueryClient();
  const client = useMemo(() => createWorkResourcesClient(tasksTransport), [tasksTransport]);
  const { scope } = useServerNavigation();
  const queryClient = useWorkQueryClient();

  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [shareWarning, setShareWarning] = useState('');
  const [drivePickerOpen, setDrivePickerOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [previewAsset, setPreviewAsset] = useState<AssetResponse | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [addedByMap, setAddedByMap] = useState<Record<string, string>>({});

  const versionRef = useRef(item.version);
  useEffect(() => {
    versionRef.current = item.version;
  }, [item.id, item.version]);

  const linkQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const isGuest = isGuestUser(app.currentUser.orgRole);
  const canUseWorkspace = access.canAccess('workspace');
  const canAttach = item.capabilities.canEdit && !item.isArchived && !isGuest && canUseWorkspace;

  const workPeople = useMemo<WorkPerson[]>(() => {
    if (people && people.length > 0) {
      return people.map((person) => ({ id: person.id, name: person.name, email: person.email }));
    }
    return app.users.map((user) => ({ id: user.id, name: user.name, email: user.email }));
  }, [people, app.users]);

  const itemPeopleTarget = useMemo(
    () => ({
      assigneeId: item.assigneeId,
      reporterId: item.reporterId,
      watcherIds: item.watcherIds,
    }),
    [item.assigneeId, item.reporterId, item.watcherIds],
  );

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

  const fileAssetIds = useMemo(
    () =>
      rows
        .filter(
          (row) =>
            !row.restricted &&
            row.hasOpenAccess &&
            row.source?.sourceModule === 'workspace' &&
            row.source.resourceType === 'file',
        )
        .map((row) => row.source!.resourceId),
    [rows],
  );
  const linkedAssets = useLinkedWorkspaceAssets(fileAssetIds, canUseWorkspace && fileAssetIds.length > 0);

  const alreadyLinkedAssetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const row of rows) {
      if (row.source?.sourceModule === 'workspace') ids.add(row.source.resourceId);
    }
    return ids;
  }, [rows]);

  const runSharing = useCallback(
    async (assetId: string, ownerId: string | null | undefined) => {
      const recipients = resolveWorkRecipients(itemPeopleTarget, workPeople, [
        app.currentUser.id,
        ownerId,
      ]);
      const outcome = await shareAssetWithWorkPeople(
        workspaceTransport,
        assetId,
        ownerId,
        recipients,
      );
      const formatted = formatShareOutcome(outcome);
      if (formatted.notice) setNotice(formatted.notice);
      if (formatted.warning) setShareWarning(formatted.warning);
    },
    [itemPeopleTarget, workPeople, app.currentUser.id, workspaceTransport],
  );

  const linkAssetToItem = useCallback(
    (asset: Pick<AssetResponse, 'id' | 'kind' | 'owner'>, share: boolean): Promise<string | null> => {
      const run = async (): Promise<string | null> => {
        setError('');
        setNotice('');
        setShareWarning('');
        try {
          const linked = await client.attachItemResourceLink(item.id, {
            expectedVersion: versionRef.current,
            source: workItemResourceRef(asset),
          });
          versionRef.current = linked.itemVersion;
          setAddedByMap((previous) => ({ ...previous, [asset.id]: app.currentUser.name }));
          await queryClient.invalidateQueries({ queryKey: ['work'] });
          if (share) {
            await runSharing(asset.id, asset.owner.id);
          }
          return null;
        } catch (caught) {
          if (isApiError(caught, 'conflict')) {
            await queryClient.invalidateQueries({ queryKey: ['work'] });
            return `${formatMutationError(caught)} Latest versions were loaded; try linking again.`;
          }
          return formatMutationError(caught);
        }
      };
      const queued = linkQueueRef.current.then(run, run);
      linkQueueRef.current = queued.then(
        () => undefined,
        () => undefined,
      );
      return queued;
    },
    [client, item.id, app.currentUser.name, queryClient, runSharing],
  );

  const handleLinkUploadedAsset = useCallback(
    async (assetId: string, share: boolean): Promise<string | null> => {
      let ownerId: string = app.currentUser.id;
      try {
        const loaded = await getAsset(workspaceTransport, assetId);
        ownerId = loaded.owner.id;
        workspaceQueryClient.setQueryData(workspaceKeys.asset(epoch, assetId), loaded);
      } catch {
        // Proceed with linking even if metadata prefetch fails; row query will retry.
      }
      const linkError = await linkAssetToItem(
        { id: assetId, kind: 'file', owner: { id: ownerId, displayName: app.currentUser.name } },
        share,
      );
      if (!linkError) {
        void invalidateAssetReads(workspaceQueryClient, epoch);
      }
      return linkError;
    },
    [app.currentUser.id, app.currentUser.name, workspaceTransport, workspaceQueryClient, epoch, linkAssetToItem],
  );

  const uploads = useItemFileUploads({
    itemId: item.id,
    isGuest,
    onLinkUploadedAsset: handleLinkUploadedAsset,
  });

  const unlink = async (row: ItemResourceLinkResponse) => {
    if (!canDetach(row) || !row.linkId || pendingId) return;
    setError('');
    setNotice('');
    setShareWarning('');
    setPendingId(row.linkId);
    const isFile = isWorkspaceFile(row.source);
    try {
      await client.unlinkItemResourceLink(item.id, row.linkId, row.itemVersion);
      await queryClient.invalidateQueries({ queryKey: ['work'] });
      setNotice(
        isFile
          ? 'Reference removed. The file was not deleted and remains in Drive.'
          : 'Reference removed. The work item and the source are unchanged.',
      );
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

  return (
    <div
      className={cn(
        'space-y-2 rounded-md transition-colors',
        dragOver && canAttach && 'border border-dashed border-primary bg-primary/5 p-2',
      )}
      onDragOver={(event) => {
        if (!canAttach || !hasDroppedFiles(event)) return;
        event.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDragOver(false);
      }}
      onDrop={(event) => {
        if (!canAttach || !hasDroppedFiles(event)) return;
        event.preventDefault();
        setDragOver(false);
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (files.length > 0) uploads.startUpload(files, !isGuest);
      }}
    >
      {canAttach && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <AttachMenuButton
            onPickFromDrive={() => setDrivePickerOpen(true)}
            onUpload={() => setUploadOpen(true)}
          />
          {dragOver && (
            <span className="text-xs font-medium text-primary">Drop files to upload and attach</span>
          )}
        </div>
      )}

      <ItemUploadProgressList
        rows={uploads.rows}
        onCancel={uploads.cancel}
        onRetryUpload={uploads.retryUpload}
        onRetryLink={uploads.retryLink}
        onDismiss={uploads.dismiss}
      />

      {rows.length === 0 ? (
        <p className="text-[13px] text-fg-3">No linked resources.</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {rows.map((row, index) => {
            if (row.restricted || !row.source) {
              return (
                <LockedResourceRow
                  key={`restricted-${index}`}
                  title="Restricted source"
                  description="You don't have access to this origin source."
                />
              );
            }
            const detachable = canDetach(row);
            if (isWorkspaceFile(row.source)) {
              const assetEntry = linkedAssets.get(row.source.resourceId);
              if (!row.hasOpenAccess || !canUseWorkspace || assetEntry?.locked) {
                return (
                  <LockedResourceRow
                    key={row.id ?? row.linkId ?? `locked-file-${index}`}
                    title="Restricted file"
                    description="You don't have access to open this file."
                  />
                );
              }
              if (assetEntry?.asset) {
                return (
                  <ItemFileRow
                    key={row.id ?? row.linkId ?? `file-${index}`}
                    asset={assetEntry.asset}
                    addedBy={addedByMap[assetEntry.asset.id] ?? assetEntry.asset.owner.displayName}
                    relationLabel={row.relation === 'origin' ? 'Source' : undefined}
                    canUnlink={detachable}
                    unlinking={pendingId === row.linkId}
                    onPreview={setPreviewAsset}
                    onUnlink={() => void unlink(row)}
                  />
                );
              }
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
      )}

      {error && (
        <p
          role="alert"
          className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
        >
          {error}
        </p>
      )}
      {shareWarning && (
        <p
          role="alert"
          className="cal-tone-orange rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
        >
          {shareWarning}
        </p>
      )}
      {notice && (
        <p role="status" className="text-xs text-fg-2">
          {notice}
        </p>
      )}

      <DriveFilePickerDialog
        open={drivePickerOpen}
        onOpenChange={setDrivePickerOpen}
        itemLabel={item.key}
        itemPeopleTarget={itemPeopleTarget}
        people={workPeople}
        currentUserId={app.currentUser.id}
        isGuest={isGuest}
        alreadyLinkedAssetIds={alreadyLinkedAssetIds}
        onAttach={(asset, share) => linkAssetToItem(asset, share)}
      />

      <ItemUploadDialog
        open={uploadOpen}
        onOpenChange={setUploadOpen}
        itemLabel={item.key}
        itemPeopleTarget={itemPeopleTarget}
        people={workPeople}
        currentUserId={app.currentUser.id}
        isGuest={isGuest}
        onStartUpload={(files, share) => uploads.startUpload(files, share)}
      />

      <FilePreviewDialog
        asset={previewAsset}
        onClose={() => setPreviewAsset(null)}
        onOpenInDrive={(assetId) => app.openWorkspaceAsset(assetId)}
      />
    </div>
  );
};
