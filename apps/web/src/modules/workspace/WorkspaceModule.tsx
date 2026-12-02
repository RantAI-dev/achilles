import React, { useMemo, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import { Popover } from '@base-ui/react/popover';
import NumberFlow from '@number-flow/react';
import {
  ChevronDown,
  Database,
  ExternalLink,
  Folder,
  FolderInput,
  FolderKanban,
  Globe,
  Info,
  LayoutGrid,
  List,
  Lock,
  MoreHorizontal,
  Plus,
  Settings,
  Share2,
  Star,
  Users,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type { TaskProject, WorkspaceAsset, WorkspaceAssetType } from '../../types/achilles';
import { LinkToProjectDialog } from '../../components/overlays/LinkToProjectDialog';
import { MoveToSpaceDialog } from '../../components/overlays/MoveToSpaceDialog';
import { SpaceSettingsDialog } from '../../components/overlays/SpaceSettingsDialog';
import { ASSET_META, AssetIcon } from '../../components/ui/AssetBadge';
import { Button, buttonVariants } from '../../components/ui/button';
import { SearchInput } from '../../components/ui/SearchInput';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { Select, type SelectOption } from '../../components/ui/select';
import { SpaceIcon } from '../../components/ui/SpaceIcon';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { cn } from '../../lib/cn';
import {
  canEditAsset,
  canEditInSpace,
  canManageSpace,
  canMoveAsset as canMoveAssetPermission,
  canShareAsset,
  canViewAsset,
  canViewProject,
} from '../../lib/permissions';
import { AssetThumbnailPreview } from './components/AssetThumbnailPreview';
import { BaseView } from './views/BaseView';
import { DocView } from './views/DocView';
import { FormView } from './views/FormView';
import { SheetView } from './views/SheetView';
import { SlideView } from './views/SlideView';

const TYPE_FILTER_OPTIONS: SelectOption<WorkspaceAssetType | 'all'>[] = [
  { value: 'all', label: 'All Types' },
  { value: 'doc', label: 'Docs' },
  { value: 'sheet', label: 'Sheets' },
  { value: 'slide', label: 'Slides' },
  { value: 'form', label: 'Forms' },
  { value: 'base', label: 'Base' },
];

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

  const viewableProjects = useMemo(
    () =>
      projects.filter(
        (p) => p.status !== 'archived' && canViewProject(currentUser, p, teams)
      ),
    [projects, currentUser, teams]
  );

  const projectMap = useMemo(() => {
    const map = new Map<string, TaskProject>();
    for (const p of viewableProjects) {
      map.set(p.id, p);
    }
    return map;
  }, [viewableProjects]);

  const scopedProject = activeProjectScope ? projectMap.get(activeProjectScope) ?? null : null;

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

  const spaceNameMap = useMemo(() => {
    const map = new Map<string, (typeof spaces)[number]>();
    for (const s of spaces) {
      map.set(s.id, s);
    }
    return map;
  }, [spaces]);

  const filteredAssets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return assets.filter((a) => {
      if (!canViewAsset(currentUser, a, spaces, teams)) return false;
      if (scopedProject && !a.projectIds?.includes(scopedProject.id)) return false;
      if (workspaceTypeFilter !== 'all' && a.type !== workspaceTypeFilter) return false;
      if (selectedSpaceId && a.spaceId !== selectedSpaceId) return false;
      if (driveSection === 'starred' && !a.starred) return false;
      if (driveSection === 'my-drive' && (a.driveSection !== 'my-drive' || a.ownerId !== currentUser.id)) return false;
      if (driveSection === 'shared-with-me') {
        if (a.ownerId === currentUser.id) return false;
        const isSharedWithCurrentUser = a.guests.some(
          (g) => g.email.toLowerCase() === currentUser.email.toLowerCase()
        );
        const isUnownedSharedWithMe = a.driveSection === 'shared-with-me';
        if (!isSharedWithCurrentUser && !isUnownedSharedWithMe) return false;
      }
      if (driveSection === 'shared-drives' && a.driveSection !== 'shared-drives') return false;
      if (q) {
        const spaceName = a.spaceId ? spaceNameMap.get(a.spaceId)?.name.toLowerCase() ?? '' : '';
        const projectMatch = (a.projectIds ?? []).some((pid) => {
          const p = projectMap.get(pid);
          return p ? p.name.toLowerCase().includes(q) || p.key.toLowerCase().includes(q) : false;
        });
        if (
          !a.title.toLowerCase().includes(q) &&
          !a.folder.toLowerCase().includes(q) &&
          !spaceName.includes(q) &&
          !projectMatch
        ) {
          return false;
        }
      }
      return true;
    });
  }, [
    assets,
    currentUser,
    spaces,
    teams,
    scopedProject,
    workspaceTypeFilter,
    driveSection,
    selectedSpaceId,
    searchQuery,
    spaceNameMap,
    projectMap,
  ]);

  const canMoveAsset = (a: WorkspaceAsset): boolean =>
    canMoveAssetPermission(currentUser, a, spaces, teams);

  const renderAssetMoreMenu = (a: WorkspaceAsset, compact = false) => {
    const movable = canMoveAsset(a);
    const shareable = canShareAsset(currentUser, a, spaces, teams);
    return (
      <Menu.Root>
        <Tooltip content="More actions">
          <Menu.Trigger
            aria-label="More actions"
            className={`${compact ? 'h-7 w-7' : 'h-8 w-8'} inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]`}
          >
            <MoreHorizontal className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
          </Menu.Trigger>
        </Tooltip>
        <Menu.Portal>
          <Menu.Positioner sideOffset={4} align="end" className="z-50">
            <Menu.Popup className="w-48 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
              <Menu.Item
                onClick={() => setActiveAssetId(a.id)}
                className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
              >
                <ExternalLink className="h-4 w-4 text-muted-foreground" />
                <span>Open</span>
              </Menu.Item>
              {movable && (
                <Menu.Item
                  onClick={() => setLinkingAssetId(a.id)}
                  className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                >
                  <FolderKanban className="h-4 w-4 text-muted-foreground" />
                  <span>Link to Project...</span>
                </Menu.Item>
              )}
              {movable && (
                <Menu.Item
                  onClick={() => setMovingAssetId(a.id)}
                  className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                >
                  <FolderInput className="h-4 w-4 text-muted-foreground" />
                  <span>Move to Space...</span>
                </Menu.Item>
              )}
              {shareable && (
                <Menu.Item
                  onClick={() => setShareModalAssetId(a.id)}
                  className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                >
                  <Share2 className="h-4 w-4 text-muted-foreground" />
                  <span>Share</span>
                </Menu.Item>
              )}
              <Menu.Item
                onClick={() => toggleStarAsset(a.id)}
                className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
              >
                <Star className="h-4 w-4 text-muted-foreground" />
                <span>{a.starred ? 'Unstar' : 'Star'}</span>
              </Menu.Item>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    );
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
        {/* Unified Asset Header (flush h-14) */}
        <div className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <AssetIcon type={activeAsset.type} size="sm" />
            <div className="min-w-0 flex flex-col justify-center">
              <div className="flex items-center gap-2 min-w-0">
                <h1 className="text-[15px] font-semibold leading-tight tracking-tight text-foreground truncate">
                  {activeAsset.title}
                </h1>
                {!canEditActiveAsset && (
                  <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-2 py-0.5 text-xs font-medium text-muted-foreground shrink-0">
                    Read-only
                  </span>
                )}
                {activeAsset.aiExcluded && (
                  <span className="inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300 shrink-0">
                    <Lock className="h-3 w-3" /> Confidential
                  </span>
                )}
                {activeAssetProjects.slice(0, 2).map((proj) => (
                  <span
                    key={proj.id}
                    className="hidden md:inline-flex items-center gap-1 rounded border border-border bg-muted/45 px-1.5 py-0.5 text-[10px] font-mono font-semibold text-foreground shrink-0"
                  >
                    <span
                      className="h-1.5 w-1.5 rounded-full shrink-0"
                      style={{ backgroundColor: proj.color }}
                    />
                    {proj.key}
                  </span>
                ))}
              </div>
              <p className="text-xs leading-tight text-muted-foreground truncate tabular-nums mt-0.5">
                {activeAssetSpace ? activeAssetSpace.name : 'My Drive'} · Updated {activeAsset.updatedAt}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {canMoveActiveAsset && (
              <Tooltip content="Link to Project">
                <Button
                  variant="outline"
                  size="icon"
                  onClick={() => setLinkingAssetId(activeAsset.id)}
                  aria-label="Link to Project"
                >
                  <FolderKanban className="h-4 w-4 text-muted-foreground" />
                </Button>
              </Tooltip>
            )}
            {canMoveActiveAsset && (
              <Tooltip content="Move to Space">
                <Button
                  variant="outline"
                  size="icon"
                  onClick={() => setMovingAssetId(activeAsset.id)}
                  aria-label="Move to Space"
                >
                  <FolderInput className="h-4 w-4 text-muted-foreground" />
                </Button>
              </Tooltip>
            )}
            <Tooltip content={activeAsset.starred ? 'Unstar file' : 'Star file'}>
              <Button
                variant="outline"
                size="icon"
                onClick={() => toggleStarAsset(activeAsset.id)}
                aria-label={activeAsset.starred ? 'Unstar file' : 'Star file'}
              >
                <Star
                  className={`h-4 w-4 ${
                    activeAsset.starred ? 'text-amber-400 fill-amber-400' : 'text-muted-foreground'
                  }`}
                />
              </Button>
            </Tooltip>
            {canShareActiveAsset && (
              <Button
                variant="default"
                size="md"
                onClick={() => setShareModalAssetId(activeAsset.id)}
              >
                <Share2 className="h-4 w-4" />
                Share
                {activeAsset.linkAccess === 'guest' && <Globe className="h-3.5 w-3.5 opacity-85" />}
              </Button>
            )}
          </div>
        </div>

        {/* Route to appropriate asset engine */}
        {activeAsset.type === 'doc' && <DocView asset={activeAsset} canEdit={canEditActiveAsset} />}
        {activeAsset.type === 'sheet' && <SheetView asset={activeAsset} canEdit={canEditActiveAsset} />}
        {activeAsset.type === 'slide' && <SlideView asset={activeAsset} canEdit={canEditActiveAsset} />}
        {activeAsset.type === 'form' && <FormView asset={activeAsset} canEdit={canEditActiveAsset} />}

        <MoveToSpaceDialog
          asset={movingAsset}
          open={Boolean(movingAsset)}
          onOpenChange={(open) => {
            if (!open) setMovingAssetId(null);
          }}
        />

        <LinkToProjectDialog
          asset={linkingAsset}
          open={Boolean(linkingAsset)}
          onOpenChange={(open) => {
            if (!open) setLinkingAssetId(null);
          }}
        />
      </div>
    );
  }

  const sectionTitle = activeSpace
    ? activeSpace.name
    : driveSection === 'all'
      ? 'All Files'
      : driveSection === 'starred'
        ? 'Starred'
        : driveSection === 'my-drive'
          ? 'My Drive'
          : driveSection === 'shared-with-me'
            ? 'Shared with Me'
            : 'Shared Drives';

  const SpaceBadgeIcon =
    activeSpace?.visibility === 'company'
      ? Globe
      : activeSpace?.visibility === 'private'
        ? Lock
        : Users;

  const spaceVisibilityLabel = activeSpace
    ? activeSpace.visibility === 'company'
      ? 'Company Space'
      : activeSpace.visibility === 'private'
        ? 'Private'
        : `Team · ${activeSpaceTeam?.name ?? 'Team'}`
    : null;

  return (
    <div className="h-full flex flex-col bg-background overflow-hidden">
      {/* Single-Bar Canonical Header (h-14 flush with ContextSidebar) */}
      <div className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-4 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          {activeSpace && (
            <div className="h-7 w-7 rounded-md border border-border bg-muted/50 text-foreground flex items-center justify-center shrink-0">
              <SpaceIcon icon={activeSpace.icon} className="h-3.5 w-3.5 text-muted-foreground" />
            </div>
          )}
          <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
            {sectionTitle}
          </h1>
          <span className="inline-flex items-center rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground shrink-0">
            <NumberFlow value={filteredAssets.length} />
          </span>
          {activeSpace && spaceVisibilityLabel && (
            <>
              <span className="hidden sm:inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium text-muted-foreground shrink-0">
                <SpaceBadgeIcon className="h-3 w-3 shrink-0" />
                <span>{spaceVisibilityLabel}</span>
              </span>
              {!canEditActiveSpace && (
                <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/60 px-2 py-0.5 text-xs font-medium text-muted-foreground shrink-0">
                  Read-only
                </span>
              )}
              <Popover.Root>
                <Popover.Trigger
                  openOnHover
                  delay={200}
                  closeDelay={120}
                  aria-label="Space details and access"
                  className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-muted/80 hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer shrink-0"
                >
                  <Info className="h-3.5 w-3.5" />
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Positioner sideOffset={6} align="start" className="z-50">
                    <Popover.Popup className="w-72 rounded-lg border border-border bg-popover p-3.5 text-popover-foreground shadow-lg outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:scale-[0.96] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.96] data-[ending-style]:opacity-0 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-foreground truncate">
                          {activeSpace.name}
                        </span>
                        <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground shrink-0">
                          <SpaceBadgeIcon className="h-2.5 w-2.5" />
                          <span>
                            {activeSpace.visibility === 'company'
                              ? 'Company'
                              : activeSpace.visibility === 'private'
                                ? 'Private'
                                : 'Team'}
                          </span>
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground leading-relaxed">
                        {activeSpace.description || 'Workspace container for Docs, Bases, Sheets, and Slides.'}
                      </p>
                      <div className="pt-2 border-t border-border text-[11px] text-muted-foreground space-y-1">
                        <div>
                          {activeSpace.visibility === 'company' ? (
                            <span>Visible to all organization members</span>
                          ) : activeSpace.visibility === 'team' && activeSpaceTeam ? (
                            <span className="tabular-nums">
                              Owned by <strong className="font-medium text-foreground">{activeSpaceTeam.name}</strong> (@{activeSpaceTeam.handle}) · {activeSpaceTeam.memberIds.length} members
                            </span>
                          ) : (
                            <span className="tabular-nums">
                              Restricted · {(activeSpace.memberIds?.length ?? activeSpace.managerIds.length)} authorized members
                            </span>
                          )}
                        </div>
                        <div>
                          {activeSpace.defaultAccess === 'view'
                            ? 'Read-only for regular members · Managers & Admins can edit'
                            : 'Default access: Edit for authorized members'}
                        </div>
                      </div>
                    </Popover.Popup>
                  </Popover.Positioner>
                </Popover.Portal>
              </Popover.Root>
              {canManageActiveSpace && (
                <Tooltip content="Space settings">
                  <button
                    type="button"
                    onClick={() => setSpaceSettingsOpen(true)}
                    aria-label="Space settings"
                    className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-muted/80 hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer shrink-0"
                  >
                    <Settings className="h-3.5 w-3.5" />
                  </button>
                </Tooltip>
              )}
            </>
          )}
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <SearchInput
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder="Search files..."
            className="w-44 sm:w-56"
          />

          <Select
            value={workspaceTypeFilter}
            onValueChange={setWorkspaceTypeFilter}
            options={TYPE_FILTER_OPTIONS}
            aria-label="Filter by file type"
            className="w-32 sm:w-36"
          />

          <SegmentedControl<'list' | 'grid'>
            size="md"
            value={layout}
            onValueChange={setLayout}
            ariaLabel="Layout view"
            options={[
              { value: 'list', label: 'List', icon: <List className="h-4 w-4" /> },
              { value: 'grid', label: 'Grid', icon: <LayoutGrid className="h-4 w-4" /> },
            ]}
          />

          {canEditActiveSpace ? (
            <Menu.Root>
              <Menu.Trigger
                className={cn(
                  buttonVariants({ variant: 'default', size: 'md' }),
                  'shrink-0'
                )}
              >
                <Plus className="h-4 w-4" />
                <span>New</span>
                <ChevronDown className="h-3.5 w-3.5 opacity-80" />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Positioner sideOffset={6} align="end" className="z-50">
                  <Menu.Popup className="w-52 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                    {(
                      [
                        { type: 'doc', label: 'Document' },
                        { type: 'sheet', label: 'Spreadsheet' },
                        { type: 'slide', label: 'Presentation' },
                        { type: 'form', label: 'Form' },
                      ] as { type: Exclude<WorkspaceAssetType, 'base'>; label: string }[]
                    ).map(({ type, label }) => {
                      const meta = ASSET_META[type];
                      return (
                        <Menu.Item
                          key={type}
                          onClick={() => createWorkspaceAsset(type)}
                          className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                        >
                          <meta.Icon className={`h-4 w-4 ${meta.colorClass}`} />
                          <span>{label}</span>
                        </Menu.Item>
                      );
                    })}
                    <div className="my-1 border-t border-border" />
                    <Menu.Item
                      onClick={() => openBaseTemplateModal()}
                      className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                    >
                      <Database className="h-4 w-4 text-foreground/75" />
                      <span>Base</span>
                    </Menu.Item>
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
          ) : (
            <Tooltip content="Read-only Space — contact a Space Manager or Admin to create files here">
              <span>
                <Button type="button" variant="outline" size="md" disabled>
                  <Lock className="h-3.5 w-3.5" />
                  <span>Read-only</span>
                </Button>
              </span>
            </Tooltip>
          )}
        </div>
      </div>

      {/* File Browser */}
      <div className="flex-1 overflow-y-auto px-6 py-4 pb-24">
        {filteredAssets.length === 0 ? (
          <div className="py-16 text-center space-y-3">
            <p className="text-sm text-muted-foreground">
              {scopedProject
                ? `No files linked to ${scopedProject.name} yet.`
                : 'No files match this view. Try clearing your filter or switching folders.'}
            </p>
            {scopedProject && (
              <div className="flex items-center justify-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setActiveProjectScope(null)}
                >
                  Clear project filter
                </Button>
              </div>
            )}
          </div>
        ) : layout === 'list' ? (
          <div className="w-full rounded-lg border border-border bg-card overflow-hidden">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-muted/40 border-b border-border text-xs font-medium text-muted-foreground">
                  <th className="py-2.5 pl-4 pr-4 font-medium">Name</th>
                  <th className="py-2.5 px-4 font-medium w-44 hidden lg:table-cell">Project</th>
                  <th className="py-2.5 px-4 font-medium w-48 hidden sm:table-cell">Owner</th>
                  <th className="py-2.5 px-4 font-medium w-36 hidden md:table-cell">Modified</th>
                  <th className="py-2.5 pl-4 pr-4 font-medium w-28 text-right">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/70">
                {filteredAssets.map((a) => {
                  const owner = getUserById(a.ownerId);
                  const assetSpace = a.spaceId
                    ? spaces.find((s) => s.id === a.spaceId)
                    : undefined;
                  const assetProjects = (a.projectIds ?? [])
                    .map((pid) => projectMap.get(pid))
                    .filter((p): p is TaskProject => Boolean(p));
                  const fallbackLocation =
                    a.driveSection === 'my-drive'
                      ? 'My Drive'
                      : a.driveSection === 'shared-with-me'
                        ? 'Shared with Me'
                        : a.folder || 'Shared Drives';
                  return (
                    <tr
                      key={a.id}
                      onClick={() => setActiveAssetId(a.id)}
                      className="group hover:bg-muted/35 transition-colors duration-150 cursor-pointer"
                    >
                      <td className="py-3 pl-4 pr-4">
                        <div className="flex items-center gap-3 min-w-0">
                          <AssetIcon type={a.type} size="sm" />
                          <span className="text-sm font-medium text-foreground truncate group-hover:text-primary transition-colors">
                            {a.title}
                          </span>
                          {a.starred && (
                            <Star className="h-3.5 w-3.5 text-amber-400 fill-amber-400 shrink-0" />
                          )}
                          {assetSpace ? (
                            <span className="hidden sm:inline-flex items-center gap-1 rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground shrink-0 max-w-[160px]">
                              <SpaceIcon icon={assetSpace.icon} className="h-3 w-3 shrink-0 opacity-75" />
                              <span className="truncate">{assetSpace.name}</span>
                            </span>
                          ) : (
                            <span className="hidden sm:inline-flex items-center gap-1 rounded border border-border/80 bg-muted/35 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground/85 shrink-0 max-w-[160px]">
                              <Folder className="h-3 w-3 shrink-0 opacity-70" />
                              <span className="truncate">{fallbackLocation}</span>
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4 hidden lg:table-cell">
                        {assetProjects.length > 0 ? (
                          <div className="flex items-center gap-1 flex-wrap">
                            {assetProjects.slice(0, 2).map((proj) => (
                              <Tooltip key={proj.id} content={proj.name} side="top">
                                <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/45 px-1.5 py-0.5 text-[10px] font-mono font-semibold text-foreground shrink-0">
                                  <span
                                    className="h-1.5 w-1.5 rounded-full shrink-0"
                                    style={{ backgroundColor: proj.color }}
                                  />
                                  <span>{proj.key}</span>
                                </span>
                              </Tooltip>
                            ))}
                            {assetProjects.length > 2 && (
                              <span className="text-[11px] font-mono text-muted-foreground tabular-nums">
                                +{assetProjects.length - 2}
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground/50">—</span>
                        )}
                      </td>
                      <td className="py-3 px-4 hidden sm:table-cell">
                        <div className="flex items-center gap-2 min-w-0">
                          <UserAvatar user={owner} size="xs" />
                          <span className="text-sm text-muted-foreground truncate">
                            {owner.name}
                          </span>
                        </div>
                      </td>
                      <td className="py-3 px-4 text-xs text-muted-foreground tabular-nums hidden md:table-cell">
                        {a.updatedAt}
                      </td>
                      <td
                        className="py-3 pl-4 pr-4 text-right"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="inline-flex items-center justify-end gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity duration-150">
                          <Tooltip content={a.starred ? 'Unstar' : 'Star'}>
                            <button
                              type="button"
                              onClick={() => toggleStarAsset(a.id)}
                              aria-label={a.starred ? 'Unstar file' : 'Star file'}
                              className="h-8 w-8 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
                            >
                              <Star
                                className={`h-4 w-4 ${
                                  a.starred ? 'text-amber-400 fill-amber-400' : ''
                                }`}
                              />
                            </button>
                          </Tooltip>
                          {canShareAsset(currentUser, a, spaces, teams) && (
                            <Tooltip content="Share">
                              <button
                                type="button"
                                onClick={() => setShareModalAssetId(a.id)}
                                aria-label="Share file"
                                className="h-8 w-8 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
                              >
                                <Share2 className="h-4 w-4" />
                              </button>
                            </Tooltip>
                          )}
                          {renderAssetMoreMenu(a)}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
            {filteredAssets.map((a) => {
              const owner = getUserById(a.ownerId);
              const assetSpace = a.spaceId
                ? spaces.find((s) => s.id === a.spaceId)
                : undefined;
              const assetProjects = (a.projectIds ?? [])
                .map((pid) => projectMap.get(pid))
                .filter((p): p is TaskProject => Boolean(p));
              const fallbackLocation =
                a.driveSection === 'my-drive'
                  ? 'My Drive'
                  : a.driveSection === 'shared-with-me'
                    ? 'Shared with Me'
                    : a.folder || 'Shared Drives';
              return (
                <div
                  key={a.id}
                  onClick={() => setActiveAssetId(a.id)}
                  className="group rounded-lg border border-border bg-card hover:border-primary/45 hover:shadow-xs overflow-hidden flex flex-col transition-[border-color,box-shadow] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer"
                >
                  {/* Thumbnail Preview Stage */}
                  <div className="relative h-36 bg-muted/40 border-b border-border/70 px-3 pt-3 overflow-hidden">
                    <AssetThumbnailPreview asset={a} baseRecords={baseRecords} />

                    {/* Floating Hover Actions */}
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="absolute top-2 right-2 flex items-center gap-0.5 rounded-lg border border-border/80 bg-background/95 backdrop-blur-sm p-0.5 shadow-xs opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity duration-150"
                    >
                      <Tooltip content={a.starred ? 'Unstar' : 'Star'}>
                        <button
                          type="button"
                          onClick={() => toggleStarAsset(a.id)}
                          aria-label={a.starred ? 'Unstar file' : 'Star file'}
                          className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
                        >
                          <Star
                            className={`h-3.5 w-3.5 ${
                              a.starred ? 'text-amber-400 fill-amber-400' : ''
                            }`}
                          />
                        </button>
                      </Tooltip>
                      {canShareAsset(currentUser, a, spaces, teams) && (
                        <Tooltip content="Share">
                          <button
                            type="button"
                            onClick={() => setShareModalAssetId(a.id)}
                            aria-label="Share file"
                            className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
                          >
                            <Share2 className="h-3.5 w-3.5" />
                          </button>
                        </Tooltip>
                      )}
                      {renderAssetMoreMenu(a, true)}
                    </div>
                  </div>

                  {/* Uniform Card Metadata Footer */}
                  <div className="p-3.5 flex flex-col gap-2 bg-card">
                    <div className="flex items-center gap-2 min-w-0">
                      <AssetIcon type={a.type} size="sm" />
                      <h3 className="text-sm font-semibold text-foreground group-hover:text-primary transition-colors truncate flex-1">
                        {a.title}
                      </h3>
                      {a.starred && (
                        <Star className="h-3.5 w-3.5 text-amber-400 fill-amber-400 shrink-0" />
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1">
                      {assetSpace ? (
                        <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground max-w-full">
                          <SpaceIcon icon={assetSpace.icon} className="h-2.5 w-2.5 shrink-0 opacity-75" />
                          <span className="truncate">{assetSpace.name}</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded border border-border/80 bg-muted/35 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground/85 max-w-full">
                          <Folder className="h-2.5 w-2.5 shrink-0 opacity-70" />
                          <span className="truncate">{fallbackLocation}</span>
                        </span>
                      )}
                      {assetProjects.slice(0, 2).map((proj) => (
                        <Tooltip key={proj.id} content={proj.name} side="top">
                          <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/45 px-1.5 py-0.5 text-[10px] font-mono font-semibold text-foreground shrink-0">
                            <span
                              className="h-1.5 w-1.5 rounded-full shrink-0"
                              style={{ backgroundColor: proj.color }}
                            />
                            <span>{proj.key}</span>
                          </span>
                        </Tooltip>
                      ))}
                    </div>

                    <div className="pt-0.5 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <UserAvatar user={owner} size="xs" />
                        <span className="text-xs text-muted-foreground truncate">
                          {owner.name.split(' ')[0]}
                        </span>
                      </div>
                      <span className="text-xs text-muted-foreground tabular-nums shrink-0">
                        {a.updatedAt}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <SpaceSettingsDialog
        space={activeSpace}
        open={spaceSettingsOpen && Boolean(activeSpace)}
        onOpenChange={setSpaceSettingsOpen}
      />

      <MoveToSpaceDialog
        asset={movingAsset}
        open={Boolean(movingAsset)}
        onOpenChange={(open) => {
          if (!open) setMovingAssetId(null);
        }}
      />

      <LinkToProjectDialog
        asset={linkingAsset}
        open={Boolean(linkingAsset)}
        onOpenChange={(open) => {
          if (!open) setLinkingAssetId(null);
        }}
      />
    </div>
  );
};
