import React, { useMemo, useState } from 'react';
import { useAchilles } from '../../store/AchillesContext';
import type { TaskProject } from '../../types/achilles';
import { canEditInSpace, canManageSpace, canMoveAsset as canMoveAssetPermission } from '../../lib/permissions';
import { useStarAsset, useUnstarAsset } from '../../api/queries/useWorkspaceAssets';
import { BaseView } from './views/BaseView';
import { AssetEditorRoute } from './drive/AssetEditorRoute';
import { AssetHeader } from './drive/AssetHeader';
import { DriveDialogs, MoveAndLinkDialogs } from './drive/DriveDialogs';
import { DriveEmptyState } from './drive/DriveEmptyState';
import { DriveFileGrid } from './drive/DriveFileGrid';
import { DriveFileList } from './drive/DriveFileList';
import { DriveTitleBar } from './drive/DriveTitleBar';
import { DriveToolbar } from './drive/DriveToolbar';
import type { DriveAssetActions } from './drive/driveTypes';
import { OpenedAssetStatus } from './drive/OpenedAssetStatus';
import { useDriveFilters } from './drive/useDriveFilters';
import { useEditorAsset } from './drive/useEditorAsset';

// Sharing moves to the API in a later task, so no opened file offers Share yet. This is the one switch:
// set it to true to bring Share back in the opened header and in BaseView, where the file's rights allow it.
const SHARE_OPENED_FILE = false;

export const WorkspaceModule: React.FC = () => {
  const {
    currentUser,
    assets,
    baseRecords,
    spaces,
    teams,
    projects,
    activeProjectScope,
    setActiveProjectScope,
    activeAssetId,
    setActiveAssetId,
    workspaceTypeFilter,
    setWorkspaceTypeFilter,
    driveSection,
    selectedSpaceId,
    toggleStarAsset,
    setShareModalAssetId,
    createWorkspaceAsset,
    openBaseTemplateModal,
    getUserById,
  } = useAchilles();

  const [layout, setLayout] = useState<'grid' | 'list'>('list');
  const [searchQuery, setSearchQuery] = useState('');
  const [spaceSettingsOpen, setSpaceSettingsOpen] = useState(false);
  const [movingAssetId, setMovingAssetId] = useState<string | null>(null);
  const [linkingAssetId, setLinkingAssetId] = useState<string | null>(null);

  // The opened file comes from the server; the Drive list still reads the context.
  const { query: openedQuery, opened } = useEditorAsset(activeAssetId);
  const starAsset = useStarAsset();
  const unstarAsset = useUnstarAsset();

  const movingAsset = movingAssetId ? assets.find((a) => a.id === movingAssetId) ?? null : null;
  const linkingAsset = linkingAssetId ? assets.find((a) => a.id === linkingAssetId) ?? null : null;

  const { projectMap, scopedProject, filteredAssets } = useDriveFilters({
    currentUser,
    assets,
    spaces,
    teams,
    projects,
    activeProjectScope,
    selectedSpaceId,
    driveSection,
    workspaceTypeFilter,
    searchQuery,
  });

  const activeSpace = useMemo(
    () => (selectedSpaceId ? spaces.find((s) => s.id === selectedSpaceId) ?? null : null),
    [spaces, selectedSpaceId]
  );

  const activeSpaceTeam = useMemo(
    () => (activeSpace?.teamId ? teams.find((t) => t.id === activeSpace.teamId) ?? null : null),
    [teams, activeSpace]
  );

  const canManageActiveSpace = useMemo(
    () => (activeSpace ? canManageSpace(currentUser, activeSpace, teams) : false),
    [activeSpace, currentUser, teams]
  );

  const canEditActiveSpace = useMemo(
    () => (activeSpace ? canEditInSpace(currentUser, activeSpace, teams) : true),
    [activeSpace, currentUser, teams]
  );

  const assetActions: DriveAssetActions = {
    open: setActiveAssetId,
    toggleStar: toggleStarAsset,
    share: setShareModalAssetId,
    linkToProject: setLinkingAssetId,
    moveToSpace: setMovingAssetId,
  };

  // Active Asset Interactive Editor/Preview
  if (activeAssetId) {
    if (!opened) {
      return (
        <div className="h-full flex flex-col bg-background overflow-hidden">
          <OpenedAssetStatus
            loading={openedQuery.isPending}
            error={openedQuery.error}
            onBack={() => setActiveAssetId(null)}
          />
        </div>
      );
    }

    const { asset: activeAsset, rights } = opened;
    // The header and BaseView each keep their own star control, so both use this one toggle. A file the
    // server does not hold is starred in this session only.
    const toggleOpenedStar = () => {
      if (opened.remote) (activeAsset.starred ? unstarAsset : starAsset).mutate(activeAsset.id);
      toggleStarAsset(activeAsset.id);
    };
    const activeAssetSpace = activeAsset.spaceId
      ? spaces.find((s) => s.id === activeAsset.spaceId)
      : undefined;
    const canMoveActiveAsset = canMoveAssetPermission(currentUser, activeAsset, spaces, teams);
    const canShareActiveAsset = SHARE_OPENED_FILE && rights.canShare;

    if (activeAsset.type === 'base') {
      return (
        <div className="h-full flex flex-col bg-background overflow-hidden">
          <BaseView
            asset={activeAsset}
            canEdit={rights.canEdit}
            canShare={canShareActiveAsset}
            onToggleStar={toggleOpenedStar}
          />
        </div>
      );
    }

    const activeAssetProjects = (activeAsset.projectIds ?? [])
      .map((pid) => projectMap.get(pid))
      .filter((p): p is TaskProject => Boolean(p));

    return (
      <div className="h-full flex flex-col bg-background overflow-hidden">
        <AssetHeader
          asset={activeAsset}
          space={activeAssetSpace}
          projects={activeAssetProjects}
          canEdit={rights.canEdit}
          canMove={canMoveActiveAsset}
          canShare={canShareActiveAsset}
          actions={assetActions}
          onToggleStar={toggleOpenedStar}
        />

        {/* Route to appropriate asset engine */}
        <AssetEditorRoute asset={activeAsset} rights={rights} />

        <MoveAndLinkDialogs
          movingAsset={movingAsset}
          linkingAsset={linkingAsset}
          onMoveClose={() => setMovingAssetId(null)}
          onLinkClose={() => setLinkingAssetId(null)}
        />
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-background overflow-hidden">
      {/* Single-Bar Canonical Header (h-14 flush with ContextSidebar) */}
      <div className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-4 shrink-0">
        <DriveTitleBar
          driveSection={driveSection}
          activeSpace={activeSpace}
          activeSpaceTeam={activeSpaceTeam}
          canEditActiveSpace={canEditActiveSpace}
          canManageActiveSpace={canManageActiveSpace}
          itemCount={filteredAssets.length}
          onOpenSpaceSettings={() => setSpaceSettingsOpen(true)}
        />

        <DriveToolbar
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          workspaceTypeFilter={workspaceTypeFilter}
          setWorkspaceTypeFilter={setWorkspaceTypeFilter}
          layout={layout}
          setLayout={setLayout}
          canEditActiveSpace={canEditActiveSpace}
          onCreateAsset={createWorkspaceAsset}
          onOpenBaseTemplate={openBaseTemplateModal}
        />
      </div>

      {/* File Browser */}
      <div className="flex-1 overflow-y-auto px-6 py-4 pb-24">
        {filteredAssets.length === 0 ? (
          <DriveEmptyState
            scopedProject={scopedProject}
            onClearProjectFilter={() => setActiveProjectScope(null)}
          />
        ) : layout === 'list' ? (
          <DriveFileList
            assets={filteredAssets}
            currentUser={currentUser}
            spaces={spaces}
            teams={teams}
            projectMap={projectMap}
            getUserById={getUserById}
            actions={assetActions}
          />
        ) : (
          <DriveFileGrid
            assets={filteredAssets}
            baseRecords={baseRecords}
            currentUser={currentUser}
            spaces={spaces}
            teams={teams}
            projectMap={projectMap}
            getUserById={getUserById}
            actions={assetActions}
          />
        )}
      </div>

      <DriveDialogs
        activeSpace={activeSpace}
        spaceSettingsOpen={spaceSettingsOpen}
        onSpaceSettingsOpenChange={setSpaceSettingsOpen}
        movingAsset={movingAsset}
        linkingAsset={linkingAsset}
        onMoveClose={() => setMovingAssetId(null)}
        onLinkClose={() => setLinkingAssetId(null)}
      />
    </div>
  );
};
