import React, { useMemo, useState } from 'react';
import { useAchilles } from '../../store/AchillesContext';
import type { TaskProject } from '../../types/achilles';
import { canEditAsset, canEditInSpace, canManageSpace, canMoveAsset as canMoveAssetPermission, canShareAsset, canViewAsset } from '../../lib/permissions';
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
import { useDriveFilters } from './drive/useDriveFilters';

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

  const activeAsset = useMemo(() => {
    if (!activeAssetId) return null;
    const foundAsset = assets.find((a) => a.id === activeAssetId);
    if (!foundAsset || !canViewAsset(currentUser, foundAsset, spaces, teams)) {
      return null;
    }
    return foundAsset;
  }, [activeAssetId, assets, currentUser, spaces, teams]);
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
  if (activeAsset) {
    const activeAssetSpace = activeAsset.spaceId
      ? spaces.find((s) => s.id === activeAsset.spaceId)
      : undefined;
    const canEditActiveAsset = canEditAsset(currentUser, activeAsset, spaces, teams);
    const canMoveActiveAsset = canMoveAssetPermission(currentUser, activeAsset, spaces, teams);
    const canShareActiveAsset = canShareAsset(currentUser, activeAsset, spaces, teams);

    if (activeAsset.type === 'base') {
      return (
        <div className="h-full flex flex-col bg-background overflow-hidden">
          <BaseView asset={activeAsset} canEdit={canEditActiveAsset} />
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
          canEdit={canEditActiveAsset}
          canMove={canMoveActiveAsset}
          canShare={canShareActiveAsset}
          actions={assetActions}
        />

        {/* Route to appropriate asset engine */}
        <AssetEditorRoute asset={activeAsset} canEdit={canEditActiveAsset} />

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
