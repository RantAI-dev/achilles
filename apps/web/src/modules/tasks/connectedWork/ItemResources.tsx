import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  CalendarClock,
  CalendarPlus,
  Check,
  Database,
  FileText,
  Lock,
  Mail,
  MessageCircle,
  Unlink,
  Video,
} from 'lucide-react';
import { getAsset, type AssetResponse } from '../../../api/clients/workspace';
import { useAccess } from '../../../api/AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../../../api/RuntimeProvider';
import {
  invalidateAssetReads,
  useWorkspaceQueryClient,
  workspaceKeys,
} from '../../../api/queries/workspaceKeys';
import { Button } from '../../../components/ui/button';
import { cn } from '../../../lib/cn';
import { instantToWallClock } from '../../../lib/zonedTime';
import { useAchilles } from '../../../store/AchillesContext';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { AttachMenuButton } from '../attachments/AttachMenuButton';
import {
  focusNextRowOrTrigger,
  hasDroppedFiles,
  ItemAttachmentModals,
} from '../attachments/ItemAttachmentModals';
import { ItemFileRow, LockedResourceRow } from '../attachments/ItemFileRow';
import {
  ItemUploadProgressList,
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
import { ItemScheduleDialog } from './ItemScheduleDialog';
import {
  addItemLink as addItemLinkOp,
  connectedWorkSessionStore,
  resourceRefKey,
} from './connectedWorkStore';
import { canChangeWorkItem } from './itemRules';
import { useConnectedResources } from './useConnectedResources';
import { useConnectedWork } from './useConnectedWork';
import type { ResourceModule, ResourceRef, VisibleResource } from './types';

function resourceIcon(resource: VisibleResource): React.ReactNode {
  if (resource.ref.sourceModule === 'chat') return <MessageCircle className="h-4 w-4" />;
  if (resource.ref.sourceModule === 'meetings') return <Video className="h-4 w-4" />;
  if (resource.ref.sourceModule === 'mail') return <Mail className="h-4 w-4" />;
  if (resource.ref.sourceModule === 'base' || resource.assetKind === 'base') {
    return <Database className="h-4 w-4" />;
  }
  return <FileText className="h-4 w-4" />;
}

function startParts(startLocal: string): { hhmm: string } {
  return { hhmm: startLocal.slice(11, 16) };
}

export const ItemResources: React.FC<ItemSurfaceProps> = (props) => {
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
  const [notice, setNotice] = useState('');

  const attachTriggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const pendingFocusIndexRef = useRef<number | null>(null);

  const projects = props.projects.length > 0 ? props.projects : app.projects;
  const isGuest = app.currentUser.orgRole === 'guest';
  const canEdit = canChangeWorkItem(app.currentUser, props.item, projects, app.teams);
  const canUseWorkspace = access.canAccess('workspace');
  const canAttach = canEdit && !isGuest && canUseWorkspace;
  const source = resources.resolveSource(props.item);
  const sourceKey = source?.ref ? resourceRefKey(source.ref) : null;

  const workPeople = useMemo<WorkPerson[]>(
    () => app.users.map((user) => ({ id: user.id, name: user.name, email: user.email })),
    [app.users],
  );
  const itemPeopleTarget = useMemo(
    () => ({
      assigneeId: props.item.assigneeId,
      reporterId: props.item.reporterId,
      watcherIds: props.item.watcherIds,
    }),
    [props.item.assigneeId, props.item.reporterId, props.item.watcherIds],
  );
  // Somebody stays the reporter or a watcher after losing access to the item; no file goes to them.
  const readers = useRef<() => WorkPerson[]>(() => []);
  readers.current = () => {
    const item = app.tasks.find((row) => row.id === props.item.id) ?? props.item;
    const canRead = new Set(
      app.users
        .filter((user) => visibleWorkItems(user, [item], app.projects, app.teams).length > 0)
        .map((user) => user.id),
    );
    return resolveWorkRecipients(itemPeopleTarget, workPeople, [app.currentUser.id]).filter((person) =>
      canRead.has(person.id),
    );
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

  const resolvedLinks = useMemo(() => {
    const seen = new Set<string>();
    const rows: {
      link: (typeof itemLinks)[number];
      resource: VisibleResource | null;
      asset: AssetResponse | null;
      locked: boolean;
    }[] = [];
    for (const link of itemLinks) {
      const key = resourceRefKey(link.source);
      if (seen.has(key) || key === sourceKey) continue;
      seen.add(key);
      if (link.source.sourceModule === 'workspace') {
        const fetched = linkedAssets.get(link.source.resourceId);
        const asset = fetched?.asset ?? assetsById.get(link.source.resourceId) ?? null;
        if (asset && !asset.trashedAt) {
          rows.push({
            link,
            resource: resources.resolveRef(link.source),
            asset,
            locked: false,
          });
          continue;
        }
        // Any trashed or inaccessible linked Drive resource shows as locked without revealing its title.
        if (!canUseWorkspace || fetched?.locked || Boolean(asset?.trashedAt) || (!fetched?.isPending && !asset)) {
          rows.push({ link, resource: null, asset: null, locked: true });
        }
        continue;
      }
      const resource = resources.resolveRef(link.source);
      if (!resource) continue;
      rows.push({ link, resource, asset: null, locked: false });
    }
    return rows;
  }, [itemLinks, sourceKey, linkedAssets, assetsById, resources, canUseWorkspace]);

  useEffect(() => {
    if (pendingFocusIndexRef.current === null) return;
    const idx = pendingFocusIndexRef.current;
    pendingFocusIndexRef.current = null;
    requestAnimationFrame(() => {
      focusNextRowOrTrigger(listRef.current, idx, attachTriggerRef.current);
    });
  }, [resolvedLinks.length]);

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

  /** Self-contained demo linker that patches the session connected-work store even after unmount. */
  const makeLinker = useCallback(() => {
    const targetItemId = props.item.id;
    const actorId = app.currentUser.id;
    const actorName = app.currentUser.name;
    const connectedScope = JSON.stringify([epoch, app.organization.id, actorId]);
    const connectedStore = connectedWorkSessionStore(app.resetDemoData, connectedScope);
    return async (assetId: string, share: boolean): Promise<LinkShareResult> => {
      let ownerId: string = actorId;
      let kind = 'file';
      try {
        const loaded = await getAsset(workspaceTransport, assetId);
        ownerId = loaded.owner.id;
        kind = loaded.kind;
        workspaceQueryClient.setQueryData(workspaceKeys.asset(epoch, assetId), loaded);
      } catch {
        // Proceed with linking; row metadata query will retry.
      }
      const apiRef = workItemResourceRef({ id: assetId, kind });
      const ref: ResourceRef = {
        sourceModule: apiRef.sourceModule as ResourceModule,
        resourceType: apiRef.resourceType,
        resourceId: apiRef.resourceId,
      };
      const outcome = addItemLinkOp(connectedStore.snapshot(), targetItemId, ref, 'reference', actorName);
      if (!outcome.ok) return { error: outcome.error };
      connectedStore.patch(outcome.state);
      void invalidateAssetReads(workspaceQueryClient, epoch);
      if (!share) return { error: null };
      const recipients = readers.current().filter((person) => person.id !== ownerId);
      const shareResult = await shareAssetWithWorkPeople(
        workspaceTransport,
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
      setNotice('');
      const apiRef = workItemResourceRef(asset);
      const ref: ResourceRef = {
        sourceModule: apiRef.sourceModule as ResourceModule,
        resourceType: apiRef.resourceType,
        resourceId: apiRef.resourceId,
      };
      const error = actions.addItemLink(props.item.id, ref);
      if (error) return error;
      if (share) {
        const recipients = readers.current().filter((person) => person.id !== asset.owner.id);
        const outcome = await shareAssetWithWorkPeople(
          workspaceTransport,
          asset.id,
          asset.owner.id,
          recipients,
        );
        const formatted = formatShareOutcome(outcome);
        if (formatted.notice) setNotice(formatted.notice);
        if (formatted.warning) uploads.addShareWarning(asset.id, formatted.warning);
      }
      return null;
    },
    [
      actions,
      props.item.id,
      workspaceTransport,
      uploads,
    ],
  );

  const unlinkRow = (linkId: string, isFile: boolean, rowIndex: number) => {
    if (!canEdit || isGuest) return;
    uploads.clearShareWarnings();
    const err = actions.removeItemLink(linkId);
    if (!err) {
      pendingFocusIndexRef.current = rowIndex;
      setNotice(
        isFile
          ? 'Reference removed. The file was not deleted and remains in Drive.'
          : 'Reference removed. The resource was not deleted.',
      );
    }
  };

  const openInCalendar = () => {
    if (!timeBlock) return;
    const zone = timeBlock.timeZone;
    setSelectedDate(instantToWallClock(timeBlock.startsAt, zone).slice(0, 10));
    setViewMode('day');
    app.navigateToEntity('calendar');
  };

  const blockTimeLabel = timeBlock
    ? `${instantToWallClock(timeBlock.startsAt, timeBlock.timeZone).slice(0, 10)} · ${
        startParts(instantToWallClock(timeBlock.startsAt, timeBlock.timeZone)).hhmm
      }`
    : '';

  return (
    <section
      aria-label="Linked resources"
      className={cn(
        'mt-7 rounded-md transition-colors',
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
      <div className="mb-2 flex min-h-8 items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-foreground">Linked resources</h3>
        {canAttach && (
          <AttachMenuButton
            triggerRef={attachTriggerRef}
            onPickFromDrive={() => setDrivePickerOpen(true)}
            onUpload={() => setUploadOpen(true)}
          />
        )}
      </div>

      {dragOver && canAttach && (
        <p className="mb-2 text-xs font-medium text-primary">Drop files to upload and attach</p>
      )}

      <div className="mb-3 flex flex-wrap gap-1.5">
        <button
          type="button"
          onClick={() => actions.setCalendarSubscription('item', props.item.id, !followed)}
          aria-pressed={followed}
          className={`inline-flex h-8 items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 ${
            followed
              ? 'border-primary/40 bg-primary/10 text-primary'
              : 'border-border bg-background text-muted-foreground hover:text-foreground'
          }`}
        >
          {followed ? <Check className="h-3.5 w-3.5" /> : <CalendarPlus className="h-3.5 w-3.5" />}
          {followed ? 'Hide my markers' : 'Show dates in My calendar'}
        </button>
        {canEdit && !timeBlock && (
          <button
            type="button"
            onClick={() => setScheduleOpen(true)}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
          >
            <CalendarClock className="h-3.5 w-3.5" />
            Schedule time
          </button>
        )}
      </div>

      {uploads.rows.length > 0 && (
        <div className="mb-2">
          <ItemUploadProgressList
            rows={uploads.rows}
            onCancel={uploads.cancel}
            onRetryUpload={uploads.retryUpload}
            onRetryLink={uploads.retryLink}
            onDismiss={uploads.dismiss}
          />
        </div>
      )}

      {timeBlock && (
        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-primary/25 bg-primary/[0.04] px-2.5 py-2 text-xs">
          <CalendarClock className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium text-foreground">{timeBlock.title}</span>
            <span className="block text-muted-foreground">{blockTimeLabel} · Personal block</span>
          </span>
          <Button variant="outline" size="sm" className="h-8 max-md:h-11" onClick={openInCalendar}>
            Open in Calendar
          </Button>
        </div>
      )}

      {source?.resource && (
        <div className="mb-1 flex items-center gap-2 rounded-md px-1 py-1">
          <button
            type="button"
            onClick={() => resources.openResource(source.ref)}
            className="group/link flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md text-left text-[13px] text-foreground hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
          >
            <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
              {resourceIcon(source.resource)}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium underline decoration-border underline-offset-[3px] group-hover/link:decoration-current">
                {source.resource.title}
              </span>
              <span className="block truncate text-xs text-muted-foreground">
                Source · {source.resource.moduleLabel} · {source.resource.kindLabel}
              </span>
            </span>
            <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          </button>
        </div>
      )}
      {source && !source.resource && (
        <div className="mb-1 flex items-center gap-2 rounded-md px-1 py-1.5 text-[13px]">
          <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
            <Lock className="h-3.5 w-3.5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block font-medium text-foreground">Restricted source</span>
            <span className="block text-xs text-muted-foreground">
              You do not have access to the original source.
            </span>
          </span>
        </div>
      )}

      {resolvedLinks.length > 0 && (
        <ul ref={listRef} className="flex flex-col gap-1.5">
          {resolvedLinks.map(({ link, resource, asset, locked }, index) => {
            if (locked) {
              return (
                <LockedResourceRow
                  key={link.id}
                  title="Restricted file"
                  description="You don't have access to open this file."
                />
              );
            }
            if (asset && isWorkspaceFile(link.source, asset)) {
              return (
                <ItemFileRow
                  key={link.id}
                  asset={asset}
                  addedBy={link.addedByName ?? asset.owner.displayName}
                  canUnlink={canEdit && !isGuest && link.relation !== 'origin'}
                  onPreview={setPreviewAsset}
                  onUnlink={() => unlinkRow(link.id, true, index)}
                />
              );
            }
            if (!resource) return null;
            return (
              <li key={link.id} className="flex items-center gap-2 rounded-md px-1 py-1">
                <button
                  type="button"
                  onClick={() => resources.openResource(link.source)}
                  className="group/link flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md text-left text-[13px] text-foreground hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
                >
                  <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
                    {resourceIcon(resource)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium underline decoration-border underline-offset-[3px] group-hover/link:decoration-current">
                      {resource.title}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {resource.moduleLabel} · {resource.kindLabel}
                    </span>
                  </span>
                  <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                </button>
                {canEdit && !isGuest && link.relation !== 'origin' && (
                  <button
                    type="button"
                    onClick={() => unlinkRow(link.id, false, index)}
                    aria-label={`Unlink ${resource.title}`}
                    title="Unlink reference (keeps both the item and the resource)"
                    className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 max-md:w-11"
                  >
                    <Unlink className="h-3.5 w-3.5" />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {!source && resolvedLinks.length === 0 && (
        <p className="text-xs text-muted-foreground">
          Attach a Drive file or upload one to keep it alongside this work.
        </p>
      )}

      {notice && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          {notice}
        </p>
      )}

      <ItemAttachmentModals
        itemLabel={props.item.key ?? props.item.title}
        people={drivePickerOpen || uploadOpen ? readers.current() : []}
        currentUserId={app.currentUser.id}
        isGuest={isGuest}
        alreadyLinkedAssetIds={alreadyLinkedAssetIds}
        drivePickerOpen={drivePickerOpen}
        onDrivePickerOpenChange={setDrivePickerOpen}
        onAttachFromDrive={attachFromDrive}
        uploadOpen={uploadOpen}
        onUploadOpenChange={(open) => {
          setUploadOpen(open);
          if (!open) setDroppedFiles([]);
        }}
        droppedFiles={droppedFiles}
        onStartUpload={(files, share) => uploads.startUpload(files, share)}
        previewAsset={previewAsset}
        onClosePreview={() => setPreviewAsset(null)}
        onOpenInDrive={(assetId) => app.openWorkspaceAsset(assetId)}
        shareWarnings={uploads.shareWarnings}
        onDismissShareWarning={uploads.dismissShareWarning}
        warningClassName="mt-2"
      />

      <ItemScheduleDialog
        open={scheduleOpen}
        onOpenChange={setScheduleOpen}
        item={props.item}
        saveTimeBlock={actions.saveTimeBlock}
      />
    </section>
  );
};
