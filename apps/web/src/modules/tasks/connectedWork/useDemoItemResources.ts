import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { Transport } from '../../../api/http';
import { getAsset, type AssetResponse } from '../../../api/clients/workspace';
import { useAccess } from '../../../api/AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../../../api/RuntimeProvider';
import {
  invalidateAssetReads,
  useWorkspaceQueryClient,
  workspaceKeys,
} from '../../../api/queries/workspaceKeys';
import { instantToWallClock } from '../../../lib/zonedTime';
import { useAchilles } from '../../../store/AchillesContext';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import type { TaskItem, TaskProject, Team, UserProfile } from '../../../types/achilles';
import { scrollAndFocusSection } from '../attachments/AttachmentsShortcutButton';
import { focusNextRowOrTrigger } from '../attachments/ItemAttachmentModals';
import {
  useItemFileUploads,
  type LinkShareResult,
} from '../attachments/ItemUploadManager';
import { useLinkedWorkspaceAssets } from '../attachments/useLinkedWorkspaceAssets';
import {
  formatShareOutcome,
  isWorkspaceFile,
  resolveWorkRecipients,
  shareAssetWithWorkPeople,
  workItemResourceRef,
  type WorkPerson,
} from '../attachments/workPeople';
import { visibleWorkItems } from '../workShell/workVisibility';
import type { ItemSurfaceProps } from '../workSurface';
import {
  addItemLink as addItemLinkOp,
  connectedWorkSessionStore,
  resourceRefKey,
} from './connectedWorkStore';
import { canChangeWorkItem } from './itemRules';
import { useConnectedResources } from './useConnectedResources';
import { useConnectedWork } from './useConnectedWork';
import type { ResourceModule, ResourceRef, VisibleResource } from './types';

function startParts(startLocal: string): { hhmm: string } {
  return { hhmm: startLocal.slice(11, 16) };
}

/** People on a demo work item (other than the caller) who can currently open the item. */
export function resolveDemoReadableRecipients(options: {
  item: TaskItem;
  users: readonly UserProfile[];
  projects: readonly TaskProject[];
  teams: readonly Team[];
  excludeIds: readonly string[];
}): WorkPerson[] {
  const workPeople: WorkPerson[] = options.users.map((user) => ({
    id: user.id,
    name: user.name,
    email: user.email,
  }));
  const canRead = new Set(
    options.users
      .filter((user) => visibleWorkItems(user, [options.item], options.projects, options.teams).length > 0)
      .map((user) => user.id),
  );
  return resolveWorkRecipients(
    {
      assigneeId: options.item.assigneeId,
      reporterId: options.item.reporterId,
      watcherIds: options.item.watcherIds,
    },
    workPeople,
    options.excludeIds,
  ).filter((person) => canRead.has(person.id));
}

export interface DemoItemLinkerOptions {
  itemId: string;
  actorId: string;
  actorName: string;
  organizationId: string;
  resetDemoData: () => void;
  epoch: number;
  workspaceTransport: Transport;
  workspaceQueryClient: QueryClient;
  getReadableRecipients: () => WorkPerson[];
}

/**
 * Self-contained demo link + share runner that patches the session connected-work store even
 * after the panel or create dialog closes.
 */
export function createDemoItemLinker(options: DemoItemLinkerOptions) {
  const connectedScope = JSON.stringify([options.epoch, options.organizationId, options.actorId]);
  const connectedStore = connectedWorkSessionStore(options.resetDemoData, connectedScope);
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
        // Proceed with linking; row metadata query will retry.
      }
    }
    const apiRef = workItemResourceRef({ id: assetId, kind });
    const ref: ResourceRef = {
      sourceModule: apiRef.sourceModule as ResourceModule,
      resourceType: apiRef.resourceType,
      resourceId: apiRef.resourceId,
    };
    const outcome = addItemLinkOp(
      connectedStore.snapshot(),
      options.itemId,
      ref,
      'reference',
      options.actorName,
    );
    if (!outcome.ok) return { error: outcome.error };
    connectedStore.patch(outcome.state);
    void invalidateAssetReads(options.workspaceQueryClient, options.epoch);
    if (!share) return { error: null };
    const allowed = allowedRecipientIds ? new Set(allowedRecipientIds) : null;
    const recipients = options
      .getReadableRecipients()
      .filter((person) => person.id !== ownerId && (!allowed || allowed.has(person.id)));
    const shareResult = await shareAssetWithWorkPeople(
      options.workspaceTransport,
      assetId,
      ownerId,
      recipients,
    );
    const formatted = formatShareOutcome(shareResult);
    return {
      error: null,
      shareNotice: formatted.notice,
      shareWarning: formatted.warning,
    };
  };
}

export interface DemoResolvedLink {
  link: ReturnType<typeof useConnectedWork>['state']['itemLinks'][number];
  resource: VisibleResource | null;
  asset: AssetResponse | null;
  locked: boolean;
  isPending: boolean;
}

/**
 * Shared state for Attachments and Linked resources on one demo work item: one connected-work
 * subscription, one workspace-asset metadata batch, and one session-scoped upload manager.
 */
export function useDemoItemResources(props: ItemSurfaceProps) {
  const app = useAchilles();
  const access = useAccess();
  const workspaceTransport = useFeatureTransport('workspace');
  const epoch = useSessionEpoch();
  const workspaceQueryClient = useWorkspaceQueryClient();
  const resources = useConnectedResources();
  const { state, actions } = useConnectedWork();
  const setSelectedDate = useCalendarUiStore((store) => store.setSelectedDate);
  const setViewMode = useCalendarUiStore((store) => store.setViewMode);

  const [drivePickerOpen, setDrivePickerOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [droppedFiles, setDroppedFiles] = useState<readonly File[]>([]);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [previewAsset, setPreviewAsset] = useState<AssetResponse | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [attachmentNotice, setAttachmentNotice] = useState('');
  const [resourceNotice, setResourceNotice] = useState('');

  const sectionRef = useRef<HTMLElement>(null);
  const linkedSectionRef = useRef<HTMLElement>(null);
  const attachTriggerRef = useRef<HTMLButtonElement>(null);
  const attachmentListRef = useRef<HTMLUListElement>(null);
  const resourceListRef = useRef<HTMLUListElement>(null);
  const pendingFocusRef = useRef<{ kind: 'attachment' | 'resource'; index: number } | null>(null);

  const projects = props.projects.length > 0 ? props.projects : app.projects;
  const isGuest = app.currentUser.orgRole === 'guest';
  const canEdit = canChangeWorkItem(app.currentUser, props.item, projects, app.teams);
  const canUseWorkspace = access.canAccess('workspace');
  const canAttach = canEdit && !isGuest && canUseWorkspace;
  const source = resources.resolveSource(props.item);
  const sourceKey = source?.ref ? resourceRefKey(source.ref) : null;

  // Somebody stays the reporter or a watcher after losing access to the item; no file goes to them.
  const readersRef = useRef<() => WorkPerson[]>(() => []);
  readersRef.current = () => {
    const item = app.tasks.find((row) => row.id === props.item.id) ?? props.item;
    return resolveDemoReadableRecipients({
      item,
      users: app.users,
      projects: app.projects,
      teams: app.teams,
      excludeIds: [app.currentUser.id],
    });
  };

  const itemLinks = useMemo(
    () => state.itemLinks.filter((link) => link.itemId === props.item.id),
    [state.itemLinks, props.item.id],
  );

  const workspaceLinkAssetIds = useMemo(
    () =>
      itemLinks
        .filter((link) => link.source.sourceModule === 'workspace')
        .map((link) => link.source.resourceId),
    [itemLinks],
  );
  const linkedAssets = useLinkedWorkspaceAssets(
    workspaceLinkAssetIds,
    canUseWorkspace && workspaceLinkAssetIds.length > 0,
  );

  const assetsById = useMemo(
    () => new Map(resources.assets.map((asset) => [asset.id, asset])),
    [resources.assets],
  );

  const { attachmentLinks, resourceLinks } = useMemo(() => {
    const seen = new Set<string>();
    const attachments: DemoResolvedLink[] = [];
    const nonFiles: DemoResolvedLink[] = [];
    for (const link of itemLinks) {
      const key = resourceRefKey(link.source);
      if (seen.has(key) || key === sourceKey) continue;
      seen.add(key);
      if (link.source.sourceModule === 'workspace') {
        const fetched = linkedAssets.get(link.source.resourceId);
        const asset = fetched?.asset ?? assetsById.get(link.source.resourceId) ?? null;
        const isFile = isWorkspaceFile(link.source, asset);
        const target = isFile ? attachments : nonFiles;
        if (asset && !asset.trashedAt) {
          target.push({
            link,
            resource: resources.resolveRef(link.source),
            asset,
            locked: false,
            isPending: false,
          });
          continue;
        }
        // Any trashed or inaccessible linked Drive resource shows as locked without revealing its title.
        if (
          !canUseWorkspace ||
          fetched?.locked ||
          Boolean(asset?.trashedAt) ||
          (!fetched?.isPending && !asset)
        ) {
          target.push({ link, resource: null, asset: null, locked: true, isPending: false });
        } else if (fetched?.isPending && isFile) {
          target.push({ link, resource: null, asset: null, locked: false, isPending: true });
        }
        continue;
      }
      const resource = resources.resolveRef(link.source);
      if (!resource) continue;
      nonFiles.push({ link, resource, asset: null, locked: false, isPending: false });
    }
    return { attachmentLinks: attachments, resourceLinks: nonFiles };
  }, [itemLinks, sourceKey, linkedAssets, assetsById, resources, canUseWorkspace]);

  useEffect(() => {
    if (pendingFocusRef.current === null) return;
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
  }, [attachmentLinks.length, resourceLinks.length]);

  const alreadyLinkedAssetIds = useMemo(() => {
    const ids = new Set<string>();
    if (source?.ref.sourceModule === 'workspace') ids.add(source.ref.resourceId);
    for (const link of itemLinks) {
      if (link.source.sourceModule === 'workspace') ids.add(link.source.resourceId);
    }
    return ids;
  }, [source, itemLinks]);

  const followed = state.calendarSubscriptions.some(
    (row) => row.kind === 'item' && row.id === props.item.id,
  );
  const timeBlock = state.timeBlocks.find((block) => block.itemId === props.item.id);

  const makeLinker = useCallback(() => {
    const run = createDemoItemLinker({
      itemId: props.item.id,
      actorId: app.currentUser.id,
      actorName: app.currentUser.name,
      organizationId: app.organization.id,
      resetDemoData: app.resetDemoData,
      epoch,
      workspaceTransport,
      workspaceQueryClient,
      getReadableRecipients: () => readersRef.current(),
    });
    return (assetId: string, share: boolean) => run(assetId, share);
  }, [
    props.item.id,
    app.currentUser.id,
    app.currentUser.name,
    app.organization.id,
    app.resetDemoData,
    epoch,
    workspaceTransport,
    workspaceQueryClient,
  ]);

  const uploads = useItemFileUploads({
    itemId: props.item.id,
    isGuest,
    makeLinker,
  });

  const attachFromDrive = useCallback(
    async (asset: AssetResponse, share: boolean): Promise<string | null> => {
      setAttachmentNotice('');
      const apiRef = workItemResourceRef(asset);
      const ref: ResourceRef = {
        sourceModule: apiRef.sourceModule as ResourceModule,
        resourceType: apiRef.resourceType,
        resourceId: apiRef.resourceId,
      };
      const error = actions.addItemLink(props.item.id, ref);
      if (error) return error;
      if (share) {
        const recipients = readersRef.current().filter((person) => person.id !== asset.owner.id);
        const outcome = await shareAssetWithWorkPeople(
          workspaceTransport,
          asset.id,
          asset.owner.id,
          recipients,
        );
        const formatted = formatShareOutcome(outcome);
        if (formatted.notice) setAttachmentNotice(formatted.notice);
        if (formatted.warning) uploads.addShareWarning(asset.id, formatted.warning);
      }
      return null;
    },
    [actions, props.item.id, workspaceTransport, uploads],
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

  const unlinkRow = useCallback(
    (linkId: string, isFile: boolean, rowIndex: number) => {
      if (!canEdit || isGuest) return;
      if (isFile) uploads.clearShareWarnings();
      const err = actions.removeItemLink(linkId);
      if (!err) {
        pendingFocusRef.current = { kind: isFile ? 'attachment' : 'resource', index: rowIndex };
        if (isFile) {
          setAttachmentNotice('Reference removed. The file was not deleted and remains in Drive.');
        } else {
          setResourceNotice('Reference removed. The resource was not deleted.');
        }
      }
    },
    [canEdit, isGuest, uploads, actions],
  );

  const openInCalendar = useCallback(() => {
    if (!timeBlock) return;
    const zone = timeBlock.timeZone;
    setSelectedDate(instantToWallClock(timeBlock.startsAt, zone).slice(0, 10));
    setViewMode('day');
    app.navigateToEntity('calendar');
  }, [timeBlock, setSelectedDate, setViewMode, app]);

  const blockTimeLabel = timeBlock
    ? `${instantToWallClock(timeBlock.startsAt, timeBlock.timeZone).slice(0, 10)} · ${
        startParts(instantToWallClock(timeBlock.startsAt, timeBlock.timeZone)).hhmm
      }`
    : '';

  const scrollToAttachments = useCallback(() => {
    scrollAndFocusSection(sectionRef.current);
  }, []);

  return {
    app,
    item: props.item,
    resources,
    actions,
    isGuest,
    canEdit,
    canAttach,
    source,
    attachmentLinks,
    resourceLinks,
    attachmentCount: attachmentLinks.length,
    alreadyLinkedAssetIds,
    followed,
    timeBlock,
    blockTimeLabel,
    openInCalendar,
    drivePickerOpen,
    setDrivePickerOpen,
    uploadOpen,
    changeUploadOpen,
    droppedFiles,
    openUploadWithDroppedFiles,
    scheduleOpen,
    setScheduleOpen,
    previewAsset,
    setPreviewAsset,
    dragOver,
    setDragOver,
    attachmentNotice,
    resourceNotice,
    modalPeople: drivePickerOpen || uploadOpen ? readersRef.current() : [],
    uploads,
    attachFromDrive,
    unlinkRow,
    sectionRef,
    linkedSectionRef,
    attachTriggerRef,
    attachmentListRef,
    resourceListRef,
    scrollToAttachments,
  };
}

export type DemoItemResourcesState = ReturnType<typeof useDemoItemResources>;
