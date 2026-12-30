import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import type { Transport } from '../../../../api/http';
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
import { useAchilles } from '../../../../store/AchillesContext';
import { scrollAndFocusSection } from '../../attachments/AttachmentsShortcutButton';
import { focusNextRowOrTrigger } from '../../attachments/ItemAttachmentModals';
import {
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
  type WorkPeopleTarget,
  type WorkPerson,
} from '../../attachments/workPeople';
import { isGuestUser } from '../items/api';
import type { PersonOption } from '../items/people';
import { useServerNavigation, useWorkQueryClient } from '../navigation';
import { collectWorkPages } from '../pages';
import { shareWithReadableWorkPeople, useReadableWorkPeople } from './readableWorkPeople';

export function canDetachServerLink(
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

export interface ServerItemLinkerOptions {
  itemId: string;
  initialVersion: number;
  target: WorkPeopleTarget;
  people: readonly WorkPerson[];
  actorId: string;
  tasksTransport: Transport;
  workspaceTransport: Transport;
  workspaceQueryClient: QueryClient;
  workQueryClient: QueryClient;
  epoch: number;
  sessionStore: ReturnType<typeof itemUploadSessionStore>;
}

/**
 * Self-contained server link + share runner that survives panel close, dialog close, and item
 * switches, serializing links on one version counter and checking who can open the item at link time.
 */
export function createServerItemLinker(options: ServerItemLinkerOptions) {
  const client = createWorkResourcesClient(options.tasksTransport);
  return async (
    assetId: string,
    share: boolean,
    prefetchedAsset?: Pick<AssetResponse, 'id' | 'kind' | 'owner'>,
    allowedRecipientIds?: readonly string[],
  ): Promise<LinkShareResult> => {
    let ownerId: string = prefetchedAsset?.owner.id ?? options.actorId;
    let kind = prefetchedAsset?.kind ?? 'file';
    if (!prefetchedAsset) {
      try {
        const loaded = await getAsset(options.workspaceTransport, assetId);
        ownerId = loaded.owner.id;
        kind = loaded.kind;
        options.workspaceQueryClient.setQueryData(
          workspaceKeys.asset(options.epoch, assetId),
          loaded,
        );
      } catch {
        // Proceed with linking even if metadata prefetch fails; row query will retry.
      }
    }
    try {
      await options.sessionStore.enqueueItemOp(
        options.itemId,
        options.initialVersion,
        async (expectedVersion) => {
          const linked = await client.attachItemResourceLink(options.itemId, {
            expectedVersion,
            source: workItemResourceRef({ id: assetId, kind }),
          });
          return { result: linked, nextVersion: linked.itemVersion };
        },
      );
      await options.workQueryClient.invalidateQueries({ queryKey: ['work'] });
      void invalidateAssetReads(options.workspaceQueryClient, options.epoch);
      if (!share) return { error: null };
      const outcome = await shareWithReadableWorkPeople({
        tasksTransport: options.tasksTransport,
        workspaceTransport: options.workspaceTransport,
        itemId: options.itemId,
        assetId,
        ownerId,
        target: options.target,
        people: options.people,
        excludeIds: [options.actorId, ownerId],
        allowedRecipientIds,
      });
      const formatted = formatShareOutcome(outcome);
      return {
        error: null,
        shareNotice: formatted.notice,
        shareWarning: formatted.warning ? `${formatted.warning}` : null,
      };
    } catch (caught) {
      if (isApiError(caught, 'conflict')) {
        await options.workQueryClient.invalidateQueries({ queryKey: ['work'] });
        return {
          error: `${formatMutationError(caught)} Latest versions were loaded; try linking again.`,
        };
      }
      return { error: formatMutationError(caught) };
    }
  };
}

/**
 * Shared state for Attachments and Linked resources on one server work item: one links query,
 * one workspace-asset metadata batch, and one session-scoped upload manager.
 */
export function useServerItemResources(item: WorkItemDetail, people?: readonly PersonOption[]) {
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
  const [attachmentError, setAttachmentError] = useState('');
  const [attachmentNotice, setAttachmentNotice] = useState('');
  const [resourceError, setResourceError] = useState('');
  const [resourceNotice, setResourceNotice] = useState('');
  const [drivePickerOpen, setDrivePickerOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [droppedFiles, setDroppedFiles] = useState<readonly File[]>([]);
  const [previewAsset, setPreviewAsset] = useState<AssetResponse | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [addedByMap, setAddedByMap] = useState<Record<string, string>>({});

  const sectionRef = useRef<HTMLElement>(null);
  const linkedSectionRef = useRef<HTMLElement>(null);
  const attachTriggerRef = useRef<HTMLButtonElement>(null);
  const attachmentListRef = useRef<HTMLUListElement>(null);
  const resourceListRef = useRef<HTMLUListElement>(null);
  const pendingFocusRef = useRef<{ kind: 'attachment' | 'resource'; index: number } | null>(null);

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

  const { attachmentRows, resourceRows } = useMemo(() => {
    const attachments: ItemResourceLinkResponse[] = [];
    const resources: ItemResourceLinkResponse[] = [];
    for (const row of rows) {
      // Every link whose source is a Workspace file (including restricted files) lives in Attachments.
      // A restricted link without a source (or with a non-file source) stays in Linked resources.
      if (isWorkspaceFile(row.source)) {
        attachments.push(row);
      } else {
        resources.push(row);
      }
    }
    return { attachmentRows: attachments, resourceRows: resources };
  }, [rows]);

  useEffect(() => {
    if (pendingFocusRef.current === null || pendingId !== null) return;
    const target = pendingFocusRef.current;
    pendingFocusRef.current = null;
    requestAnimationFrame(() => {
      if (target.kind === 'attachment') {
        focusNextRowOrTrigger(attachmentListRef.current, target.index, attachTriggerRef.current);
      } else {
        focusNextRowOrTrigger(
          resourceListRef.current,
          target.index,
          attachTriggerRef.current ?? (linkedSectionRef.current as HTMLButtonElement | null),
        );
      }
    });
  }, [rows, pendingId]);

  const fileAssetIds = useMemo(
    () =>
      attachmentRows
        .filter((row) => !row.restricted && row.hasOpenAccess && row.source?.resourceId)
        .map((row) => row.source!.resourceId),
    [attachmentRows],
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

  const makeLinker = useCallback(() => {
    const run = createServerItemLinker({
      itemId: item.id,
      initialVersion: item.version,
      target: itemPeopleTarget,
      people: workPeople,
      actorId: app.currentUser.id,
      tasksTransport,
      workspaceTransport,
      workspaceQueryClient,
      workQueryClient: queryClient,
      epoch,
      sessionStore,
    });
    return (assetId: string, share: boolean) => run(assetId, share);
  }, [
    item.id,
    item.version,
    itemPeopleTarget,
    workPeople,
    app.currentUser.id,
    tasksTransport,
    workspaceTransport,
    workspaceQueryClient,
    queryClient,
    epoch,
    sessionStore,
  ]);

  const uploads = useItemFileUploads({
    itemId: item.id,
    isGuest,
    makeLinker,
  });

  const attachFromDrive = useCallback(
    async (asset: AssetResponse, share: boolean): Promise<string | null> => {
      setAttachmentError('');
      setAttachmentNotice('');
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
          if (formatted.notice) setAttachmentNotice(formatted.notice);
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

  const changeUploadOpen = useCallback((open: boolean) => {
    setUploadOpen(open);
    if (!open) setDroppedFiles([]);
  }, []);

  const openUploadWithDroppedFiles = useCallback((files: readonly File[]) => {
    if (files.length === 0) return;
    setDroppedFiles(files);
    setUploadOpen(true);
  }, []);

  const unlink = useCallback(
    async (row: ItemResourceLinkResponse, rowIndex: number) => {
      if (!canDetachServerLink(row, item, isGuest) || !row.linkId || pendingId) return;
      const isFile = isWorkspaceFile(row.source);
      if (isFile) {
        setAttachmentError('');
        setAttachmentNotice('');
        uploads.clearShareWarnings();
      } else {
        setResourceError('');
        setResourceNotice('');
      }
      setPendingId(row.linkId);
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
        pendingFocusRef.current = { kind: isFile ? 'attachment' : 'resource', index: rowIndex };
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        if (isFile) {
          setAttachmentNotice('Reference removed. The file was not deleted and remains in Drive.');
        } else {
          setResourceNotice('Reference removed. The work item and the source are unchanged.');
        }
      } catch (caught) {
        const message = isApiError(caught, 'conflict')
          ? `${formatMutationError(caught)} Latest versions were loaded; review and try again.`
          : formatMutationError(caught);
        if (isApiError(caught, 'conflict')) {
          await queryClient.invalidateQueries({ queryKey: ['work'] });
        }
        if (isFile) setAttachmentError(message);
        else setResourceError(message);
      } finally {
        setPendingId(null);
      }
    },
    [item, isGuest, pendingId, uploads, sessionStore, client, queryClient],
  );

  const scrollToAttachments = useCallback(() => {
    scrollAndFocusSection(sectionRef.current);
  }, []);

  return {
    app,
    access,
    item,
    isGuest,
    canUseWorkspace,
    canAttach,
    linksQuery,
    refused,
    attachmentRows,
    resourceRows,
    attachmentCount: attachmentRows.length,
    linkedAssets,
    alreadyLinkedAssetIds,
    addedByMap,
    pendingId,
    attachmentError,
    attachmentNotice,
    resourceError,
    resourceNotice,
    drivePickerOpen,
    setDrivePickerOpen,
    uploadOpen,
    changeUploadOpen,
    droppedFiles,
    openUploadWithDroppedFiles,
    previewAsset,
    setPreviewAsset,
    dragOver,
    setDragOver,
    shareable,
    uploads,
    attachFromDrive,
    unlink,
    sectionRef,
    linkedSectionRef,
    attachTriggerRef,
    attachmentListRef,
    resourceListRef,
    scrollToAttachments,
  };
}

export type ServerItemResourcesState = ReturnType<typeof useServerItemResources>;
