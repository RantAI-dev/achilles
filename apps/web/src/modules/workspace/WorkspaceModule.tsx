import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useAchilles } from '../../store/AchillesContext';
import type { TaskProject, WorkspaceAssetType } from '../../types/achilles';
import { useAccess } from '../../api/AccessProvider';
import { workspaceKindKey } from '../../api/access';
import { formatMutationError, formatUserFacingError, isRefused } from '../../api/errors';
import type { AssetListQuery } from '../../api/clients/workspace';
import {
  useDuplicateAsset,
  useStarAsset,
  useUnstarAsset,
  useWorkspaceAssets,
} from '../../api/queries/useWorkspaceAssets';
import { useCreateFile } from './useCreateFile';
import { useRecentWorkspaceAssets } from '../../api/queries/useRecentWorkspaceAssets';
import { useWorkspaceSpaces } from '../../api/queries/useWorkspaceSpaces';
import { ShareAssetDialog } from '../../components/overlays/ShareAssetDialog';
import { SpaceSettingsDialog } from '../../components/overlays/SpaceSettingsDialog';
import { Button } from '../../components/ui/button';
import { BaseView } from './views/BaseView';
import { WorkspaceWorkLinks } from './WorkspaceWorkLinks';
import { AssetEditorRoute } from './drive/AssetEditorRoute';
import { AssetHeader } from './drive/AssetHeader';
import { DriveDialogs, MoveAndLinkDialogs } from './drive/DriveDialogs';
import { DriveEmptyState, DriveLoadingRows } from './drive/DriveEmptyState';
import { DriveFileGrid } from './drive/DriveFileGrid';
import { DriveFileList } from './drive/DriveFileList';
import { DriveTitleBar } from './drive/DriveTitleBar';
import { DriveToolbar } from './drive/DriveToolbar';
import { HiddenKindCard } from './drive/HiddenKindCard';
import { placeLabel } from './drive/driveCells';
import {
  type AssetActionTarget,
  type DriveAssetActions,
  type DriveTypeFilter,
  type LinkAssetTarget,
} from './drive/driveTypes';
import { DriveStorageUnavailableNote, DriveUploadsFeedback } from './drive/DriveUploadsPanel';
import { FileVersionsHost } from './drive/FileVersionsHost';
import { FileView } from './drive/FileView';
import { OpenedAssetStatus } from './drive/OpenedAssetStatus';
import { TrashView } from './drive/TrashView';
import { TrashedAssetView } from './drive/TrashedAssetView';
import { UnsentTextLines } from './drive/UnsentTextLines';
import { useDriveAiExclusion } from './drive/useDriveAiExclusion';
import { useDriveLayout } from './drive/useDriveLayout';
import { useDriveTrash } from './drive/useDriveTrash';
import { useDriveUploads, type DriveUploadsHandle } from './uploads/driveUploadsHook';
import { useDriveFilters } from './drive/useDriveFilters';
import { useDebouncedSearch } from './drive/useDebouncedSearch';
import { useDriveSort } from './drive/useDriveSort';
import { useEditorAsset } from './drive/useEditorAsset';
import { useDocVersionHistory } from './drive/useDocVersionHistory';
import { useShowsDocScreen, useShowsSheetScreen, useShowsSlideScreen } from './docs/liveEditor';
import { useAssetProjectLinks } from './drive/projectLinks';
import { useWorkFocusSetter } from '../tasks/useWorkFocus';
import { useSessionEpoch } from '../../api/RuntimeProvider';
import { useAssetDownload } from './drive/useAssetDownload';
import { clearShareLinkEnd, markOpenedShareLinkUnstarred, useShareLinkEnd } from './shareLinkOpened';

export const WorkspaceModule: React.FC = () => {
  // One queue for the screens and for "Upload new version", which also starts from an open file.
  const driveUploads = useDriveUploads();
  return (
    <FileVersionsHost uploads={driveUploads}>
      <WorkspaceScreens driveUploads={driveUploads} />
    </FileVersionsHost>
  );
};

const WorkspaceScreens: React.FC<{ driveUploads: DriveUploadsHandle }> = ({ driveUploads }) => {
  const {
    currentUser,
    baseRecords,
    teams,
    projects,
    users,
    activeProjectScope,
    activeAssetId,
    setActiveAssetId,
    driveSection,
    setDriveSection,
    selectedSpaceId,
    setSelectedSpaceId,
    openBaseTemplateModal,
    showToast,
  } = useAchilles();
  const { canAccess, route, uploadLimits } = useAccess();
  const { setProjectScope } = useWorkFocusSetter();

  const [layout, setLayout] = useDriveLayout(currentUser.id);
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedQ = useDebouncedSearch(searchQuery);
  const [typeFilter, setTypeFilter] = useState<DriveTypeFilter>('all');
  const isTrash = driveSection === 'trash' && !selectedSpaceId;
  const [sharingAssetId, setSharingAssetId] = useState<string | null>(null);
  const [movingAsset, setMovingAsset] = useState<AssetActionTarget | null>(null);
  const [linkingAsset, setLinkingAsset] = useState<LinkAssetTarget | null>(null);
  const [renamingAsset, setRenamingAsset] = useState<{ id: string; title: string } | null>(null);
  const [spaceSettingsOpen, setSpaceSettingsOpen] = useState(false);
  // The dialog belongs to one Space; another one, or none, does not open with it.
  useEffect(() => setSpaceSettingsOpen(false), [selectedSpaceId]);
  // A file's dialog belongs to the person and the screen it was opened on. It closes while rendering:
  // an effect would first let the dialog ask the server as the next person.
  const screenKey = `${currentUser.id}/${activeAssetId}`;
  const [dialogScreen, setDialogScreen] = useState(screenKey);
  if (dialogScreen !== screenKey) {
    setDialogScreen(screenKey);
    setSharingAssetId(null);
    setMovingAsset(null);
    setLinkingAsset(null);
    setRenamingAsset(null);
  }

  const showProjects = canAccess('tasks');
  // Trash lists what may be restored, whatever project the browser is scoped to.
  const scopeActive = showProjects && activeProjectScope && !isTrash ? activeProjectScope : null;
  const projectIdsFor = useAssetProjectLinks();
  const { projectMap, scopedProject } = useDriveFilters({
    currentUser,
    teams,
    projects,
    activeProjectScope: scopeActive,
  });

  const spacesQuery = useWorkspaceSpaces();
  const spacesById = useMemo(() => new Map((spacesQuery.data ?? []).map((s) => [s.id, s])), [spacesQuery.data]);
  const { sort, sortParam, handleSortKeyChange, handleHeaderSort } = useDriveSort(Boolean(selectedSpaceId));
  const driveTrash = useDriveTrash(spacesById);
  const activeSpace = useMemo(
    () =>
      selectedSpaceId
        ? spacesQuery.data?.find((s) => s.id === selectedSpaceId) ?? null
        : null,
    [spacesQuery.data, selectedSpaceId]
  );
  const spaceMissingFromList = Boolean(
    selectedSpaceId && spacesQuery.isSuccess && activeSpace === null
  );

  const activeSpaceTeam = useMemo(
    () => (activeSpace?.teamId ? teams.find((t) => t.id === activeSpace.teamId) ?? null : null),
    [teams, activeSpace]
  );

  const kind = typeFilter === 'all' ? undefined : [typeFilter];
  const q = debouncedQ === '' ? undefined : debouncedQ;

  // Recent (the context's `all`) has no server view; every other section names one.
  // Trash always reads newest trashedAt first, so it sends no sort.
  const listQueryParam: AssetListQuery | null = selectedSpaceId
    ? { view: 'space', spaceId: selectedSpaceId, q, kind, sort: sortParam }
    : driveSection === 'trash'
      ? { view: 'trash', q, kind }
      : driveSection === 'my-drive'
        ? { view: 'my_drive', q, kind, sort: sortParam }
        : driveSection === 'shared-with-me'
          ? { view: 'shared_with_me', q, kind, sort: sortParam }
          : driveSection === 'starred'
            ? { view: 'starred', q, kind, sort: sortParam }
            : null;
  const isRecent = listQueryParam === null;

  const listQuery = useWorkspaceAssets(listQueryParam ?? { view: 'my_drive' }, {
    enabled: !isRecent && !spaceMissingFromList,
  });
  // Treat a 404/403 on the selected Space's asset list as unavailable immediately, even while
  // the Space list refresh is still in flight, so stale rows and counts leave the screen at once.
  const spaceUnavailable =
    spaceMissingFromList ||
    Boolean(selectedSpaceId && listQuery.isError && isRefused(listQuery.error));

  const canEditActiveSpace = spaceUnavailable
    ? false
    : activeSpace
      ? activeSpace.access.canCreateAssets
      : !selectedSpaceId;

  // Upload follows creating, except a guest into My Drive (the server answers 403 there);
  // in Shared, Starred and Recent it lands in My Drive, exactly as New does today.
  // No upload term for Trash: the toolbar mounts no New menu there at all (`inTrash`).
  // Without object storage the server cannot take a file, so Upload is not offered there.
  const canUploadAsToday =
    canEditActiveSpace && !(currentUser.orgRole === 'guest' && !selectedSpaceId);
  const canUpload = canUploadAsToday && uploadLimits.storageConfigured;
  const recentQuery = useRecentWorkspaceAssets({ q, kind }, { enabled: isRecent });

  // A project scope filters the loaded rows here, so keep loading pages until the filter is
  // complete; the scope is ignored entirely where projects may not be shown.
  const isFetchingNextPage = listQuery.isFetchingNextPage;
  const hasNextPage = listQuery.hasNextPage ?? false;
  const pageCount = listQuery.data?.pages.length ?? 0;
  // A page that failed waits for "Try again": asking again here would loop.
  const loadsAllPages =
    Boolean(scopeActive) && !isRecent && hasNextPage && !listQuery.isFetchNextPageError;
  useEffect(() => {
    if (loadsAllPages && !isFetchingNextPage) {
      void listQuery.fetchNextPage();
    }
  }, [loadsAllPages, isFetchingNextPage, pageCount]);

  const rawRows = isRecent
    ? recentQuery.assets
    : (listQuery.data?.pages.flatMap((page) => page.data) ?? []);
  const rows = scopeActive
    ? rawRows.filter((a) => projectIdsFor(a.id).includes(scopeActive))
    : rawRows;

  const isPending = isRecent ? recentQuery.isPending : listQuery.isPending;
  const loadError = isRecent ? recentQuery.error : listQuery.error;
  const hasPartialError = isRecent && recentQuery.hasPartialError;
  const showLoading = isPending || loadsAllPages;

  const retryLoad = () => {
    if (isRecent) {
      recentQuery.refetch();
    } else if (listQuery.isFetchNextPageError) {
      void listQuery.fetchNextPage();
    } else {
      void listQuery.refetch();
    }
  };

  const usersById = useMemo(() => new Map(users.map((u) => [u.id, u])), [users]);

  // The opened file comes from the server; the Drive list reads the same hooks.
  const { query: openedQuery, opened, loading: openedLoading, linkUnsupported, fileAsset, fileShareLinkId } =
    useEditorAsset(activeAssetId);
  const sessionEpoch = useSessionEpoch();
  const shareLinkEnd = useShareLinkEnd(activeAssetId, sessionEpoch, currentUser.id);
  const versionHistory = useDocVersionHistory(screenKey, openedQuery.data, openedQuery.error);
  const liveDoc = useShowsDocScreen(openedQuery.data, openedQuery.error);
  const liveSheet = useShowsSheetScreen(openedQuery.data, openedQuery.error);
  const liveSlide = useShowsSlideScreen(openedQuery.data, openedQuery.error);
  // Normal access keeping the file open forgets why its link ended: losing that access later
  // shows the plain not-available text, not a stale share-link message.
  useEffect(() => {
    if (shareLinkEnd && activeAssetId && openedQuery.data && !isRefused(openedQuery.error)) {
      clearShareLinkEnd(activeAssetId);
    }
  }, [shareLinkEnd, activeAssetId, openedQuery.data, openedQuery.error]);
  const starAsset = useStarAsset();
  const unstarAsset = useUnstarAsset();
  const duplicateAsset = useDuplicateAsset();
  const { toggleAiExclusion, pendingIds: aiExclusionPendingIds } = useDriveAiExclusion();
  const { createFile } = useCreateFile();
  const failToast = (title: string, err: unknown) =>
    showToast(title, formatMutationError(err), 'info');

  const downloadAsset = useAssetDownload((err) => failToast('Could not download file', err));

  // One star change per file at a time: a second click on the old state would send it again.
  const starring = useRef(new Set<string>());
  const toggleServerStar = (assetId: string, starred: boolean) => {
    if (starring.current.has(assetId)) return;
    starring.current.add(assetId);
    void (starred ? unstarAsset : starAsset)
      .mutateAsync(assetId)
      .then(() => {
        // A link-only file's copy comes from the link's answer, which no read refreshes.
        if (starred) markOpenedShareLinkUnstarred(assetId);
      })
      .catch((err) => failToast('Could not update star', err))
      .finally(() => starring.current.delete(assetId));
  };

  const assetActions: DriveAssetActions = {
    open: setActiveAssetId,
    toggleStar: (asset) => toggleServerStar(asset.id, asset.isStarred),
    share: setSharingAssetId,
    linkToProject: setLinkingAsset,
    moveToSpace: setMovingAsset,
    rename: setRenamingAsset,
    duplicate: (asset) => {
      void duplicateAsset
        .mutateAsync({ assetId: asset.id, body: {} })
        .catch((err) => failToast('Could not duplicate file', err));
    },
    download: downloadAsset,
    trash: driveTrash.trash,
    toggleAiExclusion,
  };

  // Share opens for one asset id, from the list, a card, a menu, or an open file's header.
  const shareDialog = (
    <ShareAssetDialog
      assetId={sharingAssetId}
      open={Boolean(sharingAssetId)}
      onOpenChange={(open) => {
        if (!open) setSharingAssetId(null);
      }}
    />
  );

  // Every kind goes through the one create hook, which chooses the place as this screen's
  // selected Space. Base keeps the template dialog (see DriveNewMenu).
  const handleCreateAsset = (type: WorkspaceAssetType) => {
    if (type === 'base') return;
    void createFile(type, { fromWorkspace: true });
  };

  // Uploads land in the selected Space, else My Drive: the same place New creates from here.
  const handleUploadFiles = (files: FileList) => {
    driveUploads.enqueue(Array.from(files), selectedSpaceId);
  };

  const clearFilters = () => {
    setSearchQuery('');
    setTypeFilter('all');
  };

  const hasFilters = Boolean(debouncedQ) || typeFilter !== 'all';

  // Active Asset Interactive Editor/Preview
  if (activeAssetId) {
    // A trashed asset never opens its editor: it shows its trashed state with Restore.
    if (openedQuery.data?.trashedAt && !isRefused(openedQuery.error)) {
      return (
        <div className="h-full flex flex-col bg-background overflow-hidden">
          <TrashedAssetView
            asset={openedQuery.data}
            currentUserId={currentUser.id}
            spacesById={spacesById}
            spacesPending={spacesQuery.isPending}
            onBack={() => {
              setDriveSection('trash');
              setSelectedSpaceId(null);
              setActiveAssetId(null);
            }}
            onBackToDrive={() => setActiveAssetId(null)}
            autoFocusBack={driveSection !== 'trash'}
          />
        </div>
      );
    }
    if (!opened && fileAsset) {
      return (
        <div className="h-full flex flex-col bg-background overflow-hidden">
          <FileView
            key={fileAsset.id}
            asset={fileAsset}
            shareLinkId={fileShareLinkId}
            linkEnd={shareLinkEnd}
            onBack={() => setActiveAssetId(null)}
            onError={(err) => failToast('Could not download file', err)}
            onOpenTrash={driveTrash.openTrash}
          />
        </div>
      );
    }

    if (!opened) {
      return (
        <div className="h-full flex flex-col bg-background overflow-hidden">
          <OpenedAssetStatus
            loading={openedLoading}
            linkEnd={shareLinkEnd}
            error={openedQuery.error}
            unsupported={linkUnsupported}
            onBack={() => setActiveAssetId(null)}
          />
        </div>
      );
    }

    const { asset: activeAsset, rights, spaceName, ownerName } = opened;
    const place = spaceName ?? placeLabel(activeAsset.ownerId, currentUser.id);
    // The header and BaseView each keep their own star control, so both use this one toggle.
    const toggleOpenedStar = () =>
      toggleServerStar(activeAsset.id, Boolean(activeAsset.starred));
    const canShareActiveAsset = rights.canShare;

    const activeAssetProjects = showProjects
      ? projectIdsFor(activeAsset.id)
          .map((pid) => projectMap.get(pid))
          .filter((p): p is TaskProject => Boolean(p))
      : [];

    const assetHeader = (
      <>
        <AssetHeader
          asset={activeAsset}
          place={place}
          projects={activeAssetProjects}
          canEdit={rights.canEdit}
          canMove={rights.canMove}
          canLinkToProject={rights.canMove && showProjects}
          canShare={canShareActiveAsset}
          canTrash={openedQuery.data ? driveTrash.canTrash(openedQuery.data) : false}
          actions={assetActions}
          onToggleStar={opened.canStar ? toggleOpenedStar : undefined}
          onOpenHistory={versionHistory.onOpen}
        />
        {versionHistory.panel}
      </>
    );
    const kindRoute = route(workspaceKindKey(activeAsset.type));
    const prototypeNote =
      !liveDoc && !liveSheet && !liveSlide && route('workspace') === 'api' && kindRoute === 'demo' ? (
        <p
          role="note"
          className="border-b border-border bg-muted/30 px-6 py-2 text-xs text-muted-foreground"
        >
          This editor is a prototype. Changes stay in this browser and are not saved.
        </p>
      ) : null;

    if (kindRoute === 'hidden' && !liveDoc && !liveSheet && !liveSlide) {
      return (
        <div className="h-full flex flex-col bg-background overflow-hidden">
          {assetHeader}
          <HiddenKindCard
            asset={activeAsset}
            ownerName={ownerName}
            place={place}
          />
          <MoveAndLinkDialogs
            movingAsset={movingAsset}
            linkingAsset={linkingAsset}
            onMoveClose={() => setMovingAsset(null)}
            onLinkClose={() => setLinkingAsset(null)}
          />
          {shareDialog}
        </div>
      );
    }

    if (activeAsset.type === 'base') {
      return (
        <div className="h-full flex flex-col bg-background overflow-hidden">
          {prototypeNote}
          <WorkspaceWorkLinks assetId={activeAsset.id} kind={activeAsset.type} />
          <BaseView
            key={activeAsset.id}
            asset={activeAsset}
            canEdit={rights.canEdit}
            canShare={canShareActiveAsset}
            onShare={() => setSharingAssetId(activeAsset.id)}
            onToggleStar={opened.canStar ? toggleOpenedStar : undefined}
          />
          {shareDialog}
        </div>
      );
    }

    return (
      <div className="h-full flex flex-col bg-background overflow-hidden">
        {assetHeader}
        <WorkspaceWorkLinks assetId={activeAsset.id} kind={activeAsset.type} />
        {prototypeNote}

        {/* Route to appropriate asset engine */}
        <AssetEditorRoute key={activeAsset.id} asset={activeAsset} rights={rights} liveDoc={liveDoc} liveSheet={liveSheet} liveSlide={liveSlide} />

        <MoveAndLinkDialogs
          movingAsset={movingAsset}
          linkingAsset={linkingAsset}
          onMoveClose={() => setMovingAsset(null)}
          onLinkClose={() => setLinkingAsset(null)}
        />
        {shareDialog}
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-background overflow-hidden">
      {/* One bar of 56px, flush with ContextSidebar. A long Space title or a phone wraps the toolbar
          below it, and the bar grows with it: a fixed height would let the toolbar cover the list. */}
      <div className="px-6 border-b border-border bg-card flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2 min-h-14 shrink-0">
        <DriveTitleBar
          driveSection={driveSection}
          inSpace={Boolean(selectedSpaceId)}
          activeSpace={spaceUnavailable ? null : activeSpace}
          activeSpaceTeam={spaceUnavailable ? null : activeSpaceTeam}
          canEditActiveSpace={canEditActiveSpace}
          itemCount={spaceUnavailable ? 0 : rows.length}
          hasMore={!isRecent && !spaceUnavailable && hasNextPage}
          onOpenSpaceSettings={() => setSpaceSettingsOpen(true)}
        />

        <DriveToolbar
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          typeFilter={typeFilter}
          setTypeFilter={setTypeFilter}
          layout={layout}
          setLayout={setLayout}
          canEditActiveSpace={canEditActiveSpace}
          onCreateAsset={handleCreateAsset}
          onOpenBaseTemplate={openBaseTemplateModal}
          canUpload={canUpload}
          onUploadFiles={handleUploadFiles}
          importPlace={{ spaceId: selectedSpaceId, onOpenAsset: setActiveAssetId }}
          showSort={!isRecent && !isTrash}
          inTrash={isTrash}
          inSpace={Boolean(selectedSpaceId)}
          sortKey={sort.key}
          onSortKeyChange={handleSortKeyChange}
        />
      </div>

      {/* File Browser */}
      <div className="flex-1 overflow-y-auto px-6 py-4 pb-24">
        {!uploadLimits.storageConfigured && canUploadAsToday && !isTrash && <DriveStorageUnavailableNote />}
        <UnsentTextLines userId={currentUser.id} />
        <DriveUploadsFeedback driveUploads={driveUploads} onOpenTrash={driveTrash.openTrash} />
        {spaceUnavailable ? (
          <div className="py-16 text-center space-y-3">
            <p className="text-sm text-muted-foreground">This Space is not available</p>
            <div className="flex items-center justify-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setSelectedSpaceId(null);
                  setDriveSection('my-drive');
                  setActiveAssetId(null);
                }}
              >
                Go to My Drive
              </Button>
            </div>
          </div>
        ) : showLoading ? (
          <DriveLoadingRows />
        ) : loadError && rows.length === 0 ? (
          <div className="py-16 text-center space-y-3">
            <p className="text-sm text-muted-foreground">
              {formatUserFacingError(loadError, 'Could not load files.')}
            </p>
            <div className="flex items-center justify-center gap-2">
              <Button type="button" variant="outline" size="sm" onClick={retryLoad}>
                Try again
              </Button>
            </div>
          </div>
        ) : (
          <>
            {(hasPartialError || (loadError && rows.length > 0)) && (
              <div className="mb-3 flex items-center gap-2">
                <p role="alert" className="text-sm text-muted-foreground">
                  {hasPartialError && rows.length > 0
                    ? 'Some files could not be loaded.'
                    : formatUserFacingError(loadError, 'Could not load more files.')}
                </p>
                <Button type="button" variant="outline" size="sm" onClick={retryLoad}>
                  Try again
                </Button>
              </div>
            )}
            {isTrash ? (
              <TrashView
                assets={rows}
                currentUserId={currentUser.id}
                spacesById={spacesById}
                onOpen={setActiveAssetId}
                hasFilters={hasFilters}
                onClearFilters={clearFilters}
                hasMore={hasNextPage}
                isFetchingNextPage={listQuery.isFetchingNextPage}
                onShowMore={() => void listQuery.fetchNextPage()}
              />
            ) : rows.length === 0 ? (
              <DriveEmptyState
                scopedProject={scopedProject}
                recentOnly={isRecent}
                onClearProjectFilter={() => setProjectScope(null)}
                hasFilters={hasFilters}
                onClearFilters={clearFilters}
              />
            ) : layout === 'list' ? (
              <DriveFileList
                assets={rows}
                actions={assetActions}
                showProjects={showProjects}
                projectMap={projectMap}
                projectIdsFor={projectIdsFor}
                usersById={usersById}
                currentUserId={currentUser.id}
                spacesById={spacesById}
                orgRole={currentUser.orgRole}
                aiExclusionPendingIds={aiExclusionPendingIds}
                sortable={!isRecent}
                sortKey={sort.key}
                sortDir={sort.dir}
                onSort={handleHeaderSort}
              />
            ) : (
              <DriveFileGrid
                assets={rows}
                baseRecords={baseRecords}
                actions={assetActions}
                showProjects={showProjects}
                projectMap={projectMap}
                projectIdsFor={projectIdsFor}
                usersById={usersById}
                currentUserId={currentUser.id}
                spacesById={spacesById}
                orgRole={currentUser.orgRole}
                aiExclusionPendingIds={aiExclusionPendingIds}
              />
            )}
            {!isRecent && !isTrash && hasNextPage && (
              <div className="mt-4 flex justify-center">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={listQuery.isFetchingNextPage}
                  onClick={() => void listQuery.fetchNextPage()}
                >
                  Show more
                </Button>
              </div>
            )}
          </>
        )}
      </div>

      <DriveDialogs
        movingAsset={movingAsset}
        linkingAsset={linkingAsset}
        renamingAsset={renamingAsset}
        onMoveClose={() => setMovingAsset(null)}
        onLinkClose={() => setLinkingAsset(null)}
        onRenameClose={() => setRenamingAsset(null)}
      />

      <SpaceSettingsDialog
        spaceId={selectedSpaceId}
        open={spaceSettingsOpen}
        onOpenChange={setSpaceSettingsOpen}
      />

      {shareDialog}
    </div>
  );
};
