import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getAsset, type AssetResponse } from '../../../../api/clients/workspace';
import { formatMutationError, isApiError, isRefused } from '../../../../api/errors';
import {
  createWorkResourcesClient,
  type ItemResourceLinkResponse,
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
import {
  focusNextRowOrTrigger,
  hasDroppedFiles,
  ItemAttachmentModals,
} from '../../attachments/ItemAttachmentModals';
import { ItemFileRow, LockedResourceRow } from '../../attachments/ItemFileRow';
import {
  ItemUploadProgressList,
  useItemFileUploads,
  type LinkShareResult,
} from '../../attachments/ItemUploadManager';
import { itemUploadSessionStore } from '../../attachments/itemUploadStore';
import { useLinkedWorkspaceAssets } from '../../attachments/useLinkedWorkspaceAssets';
import {
  formatShareOutcome,
  isWorkspaceFile,
  resolveWorkRecipients,
  workItemResourceRef,
  type WorkPerson,
} from '../../attachments/workPeople';
import { isGuestUser } from '../items/api';
import type { PersonOption } from '../items/people';
import { useServerNavigation, useWorkQueryClient } from '../navigation';
import { collectWorkPages } from '../pages';
import { shareWithReadableWorkPeople, useReadableWorkPeople } from './readableWorkPeople';
import { ServerResourceRow, sourceLabel } from './ServerResourceRow';

export { sourceLabel };

export interface ServerItemResourcesProps {
  item: WorkItemDetail;
  people?: readonly PersonOption[];
}

function canDetach(
  row: ItemResourceLinkResponse,
  item: WorkItemDetail,
  isGuest: boolean,
): boolean {
  return (
    !item.isArchived &&
    item.capabilities.canEdit &&
    !isGuest &&
    row.relation === 'reference' &&
    Boolean(row.linkId) &&
    row.hasDetachAccess &&
    row.capabilities.hasDetachAccess &&
    !row.restricted
  );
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
  const [drivePickerOpen, setDrivePickerOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [droppedFiles, setDroppedFiles] = useState<readonly File[]>([]);
  const [previewAsset, setPreviewAsset] = useState<AssetResponse | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [addedByMap, setAddedByMap] = useState<Record<string, string>>({});

  const attachTriggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const pendingFocusIndexRef = useRef<number | null>(null);

  const isGuest = isGuestUser(app.currentUser.orgRole);
  const canUseWorkspace = access.canAccess('workspace');
  const canAttach = item.capabilities.canEdit && !item.isArchived && !isGuest && canUseWorkspace;
  const uploadScopeKey = `${epoch}|${app.organization.id}|${app.currentUser.id}`;
  const sessionStore = useMemo(() => itemUploadSessionStore(uploadScopeKey), [uploadScopeKey]);

  useEffect(() => {
    sessionStore.syncItemVersion(item.id, item.version);
  }, [sessionStore, item.id, item.version]);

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
  const peopleOnItem = useMemo(
    () => resolveWorkRecipients(itemPeopleTarget, workPeople, [app.currentUser.id]),
    [itemPeopleTarget, workPeople, app.currentUser.id],
  );
  const shareable = useReadableWorkPeople(
    tasksTransport,
    item.id,
    item.version,
    peopleOnItem,
    canAttach && (drivePickerOpen || uploadOpen),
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

  useEffect(() => {
    if (pendingFocusIndexRef.current === null || pendingId !== null) return;
    const idx = pendingFocusIndexRef.current;
    pendingFocusIndexRef.current = null;
    requestAnimationFrame(() => {
      focusNextRowOrTrigger(listRef.current, idx, attachTriggerRef.current);
    });
  }, [rows, pendingId]);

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
  const linkedAssets = useLinkedWorkspaceAssets(
    fileAssetIds,
    canUseWorkspace && fileAssetIds.length > 0,
  );

  const alreadyLinkedAssetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const row of rows) {
      if (row.source?.sourceModule === 'workspace') ids.add(row.source.resourceId);
    }
    return ids;
  }, [rows]);

  /** Self-contained link + share runner that survives panel close / item switches. */
  const makeLinker = useCallback(() => {
    const targetItemId = item.id;
    const initialVersion = item.version;
    const capturedPeopleTarget = itemPeopleTarget;
    const capturedPeople = workPeople;
    const actorId = app.currentUser.id;
    const actorName = app.currentUser.name;
    return async (assetId: string, share: boolean): Promise<LinkShareResult> => {
      let ownerId: string = actorId;
      let kind = 'file';
      try {
        const loaded = await getAsset(workspaceTransport, assetId);
        ownerId = loaded.owner.id;
        kind = loaded.kind;
        workspaceQueryClient.setQueryData(workspaceKeys.asset(epoch, assetId), loaded);
      } catch {
        // Proceed with linking even if metadata prefetch fails; row query will retry.
      }
      try {
        await sessionStore.enqueueItemOp(targetItemId, initialVersion, async (expectedVersion) => {
          const linked = await client.attachItemResourceLink(targetItemId, {
            expectedVersion,
            source: workItemResourceRef({ id: assetId, kind }),
          });
          return { result: linked, nextVersion: linked.itemVersion };
        });
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        void invalidateAssetReads(workspaceQueryClient, epoch);
        if (!share) return { error: null };
        const outcome = await shareWithReadableWorkPeople({
          tasksTransport,
          workspaceTransport,
          itemId: targetItemId,
          assetId,
          ownerId,
          target: capturedPeopleTarget,
          people: capturedPeople,
          excludeIds: [actorId, ownerId],
        });
        const formatted = formatShareOutcome(outcome);
        return {
          error: null,
          shareNotice: formatted.notice,
          shareWarning: formatted.warning
            ? `${formatted.warning}`
            : null,
        };
      } catch (caught) {
        if (isApiError(caught, 'conflict')) {
          await queryClient.invalidateQueries({ queryKey: ['work'] });
          return {
            error: `${formatMutationError(caught)} Latest versions were loaded; try linking again.`,
          };
        }
        return { error: formatMutationError(caught) };
      } finally {
        void actorName;
      }
    };
  }, [
    item.id,
    item.version,
    itemPeopleTarget,
    workPeople,
    app.currentUser.id,
    app.currentUser.name,
    tasksTransport,
    workspaceTransport,
    workspaceQueryClient,
    epoch,
    sessionStore,
    client,
    queryClient,
  ]);

  const uploads = useItemFileUploads({
    itemId: item.id,
    isGuest,
    makeLinker,
  });

  const attachFromDrive = useCallback(
    async (asset: AssetResponse, share: boolean): Promise<string | null> => {
      setError('');
      setNotice('');
      try {
        await sessionStore.enqueueItemOp(item.id, item.version, async (expectedVersion) => {
          const linked = await client.attachItemResourceLink(item.id, {
            expectedVersion,
            source: workItemResourceRef(asset),
          });
          return { result: linked, nextVersion: linked.itemVersion };
        });
        setAddedByMap((previous) => ({ ...previous, [asset.id]: app.currentUser.name }));
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        if (share) {
          const outcome = await shareWithReadableWorkPeople({
            tasksTransport,
            workspaceTransport,
            itemId: item.id,
            assetId: asset.id,
            ownerId: asset.owner.id,
            target: itemPeopleTarget,
            people: workPeople,
            excludeIds: [app.currentUser.id, asset.owner.id],
          });
          const formatted = formatShareOutcome(outcome);
          if (formatted.notice) setNotice(formatted.notice);
          if (formatted.warning) uploads.addShareWarning(asset.id, formatted.warning);
        }
        return null;
      } catch (caught) {
        if (isApiError(caught, 'conflict')) {
          await queryClient.invalidateQueries({ queryKey: ['work'] });
          return `${formatMutationError(caught)} Latest versions were loaded; try linking again.`;
        }
        return formatMutationError(caught);
      }
    },
    [
      sessionStore,
      item.id,
      item.version,
      client,
      app.currentUser.name,
      app.currentUser.id,
      queryClient,
      itemPeopleTarget,
      workPeople,
      tasksTransport,
      workspaceTransport,
      uploads,
    ],
  );

  const changeUploadOpen = (open: boolean) => {
    setUploadOpen(open);
    if (!open) setDroppedFiles([]);
  };

  const unlink = async (row: ItemResourceLinkResponse, rowIndex: number) => {
    if (!canDetach(row, item, isGuest) || !row.linkId || pendingId) return;
    setError('');
    setNotice('');
    uploads.clearShareWarnings();
    setPendingId(row.linkId);
    const isFile = isWorkspaceFile(row.source);
    const linkId = row.linkId;
    try {
      await sessionStore.enqueueItemOp(
        item.id,
        Math.max(item.version, row.itemVersion),
        async (expectedVersion) => {
          await client.unlinkItemResourceLink(item.id, linkId, expectedVersion);
          return { result: undefined, nextVersion: expectedVersion + 1 };
        },
      );
      pendingFocusIndexRef.current = rowIndex;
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
        if (files.length === 0) return;
        setDroppedFiles(files);
        setUploadOpen(true);
      }}
    >
      {canAttach && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <AttachMenuButton
            triggerRef={attachTriggerRef}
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
        <ul ref={listRef} className="flex flex-col gap-1.5">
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
            const detachable = canDetach(row, item, isGuest);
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
                    onUnlink={() => void unlink(row, index)}
                  />
                );
              }
            }
            return (
              <ServerResourceRow
                key={row.id ?? row.linkId ?? `${row.relation}-${index}`}
                row={row}
                source={row.source}
                app={app}
                access={access}
                detachable={detachable}
                unlinking={pendingId === row.linkId}
                onUnlink={() => void unlink(row, index)}
              />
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
      {notice && (
        <p role="status" className="text-xs text-fg-2">
          {notice}
        </p>
      )}

      <ItemAttachmentModals
        itemLabel={item.key}
        people={shareable.people}
        peopleNote={shareable.note}
        currentUserId={app.currentUser.id}
        isGuest={isGuest}
        alreadyLinkedAssetIds={alreadyLinkedAssetIds}
        drivePickerOpen={drivePickerOpen}
        onDrivePickerOpenChange={setDrivePickerOpen}
        onAttachFromDrive={attachFromDrive}
        uploadOpen={uploadOpen}
        onUploadOpenChange={changeUploadOpen}
        droppedFiles={droppedFiles}
        onStartUpload={(files, share) => uploads.startUpload(files, share)}
        previewAsset={previewAsset}
        onClosePreview={() => setPreviewAsset(null)}
        onOpenInDrive={(assetId) => app.openWorkspaceAsset(assetId)}
        shareWarnings={uploads.shareWarnings}
        onDismissShareWarning={uploads.dismissShareWarning}
      />
    </div>
  );
};
