import React, { useMemo, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import NumberFlow from '@number-flow/react';
import {
  ArrowLeft,
  ExternalLink,
  Globe,
  LayoutGrid,
  List,
  Lock,
  MoreHorizontal,
  Search,
  Share2,
  Star,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type { WorkspaceAssetType } from '../../types/achilles';
import { AssetIcon } from '../../components/ui/AssetBadge';
import { Button } from '../../components/ui/button';
import { Select, type SelectOption } from '../../components/ui/select';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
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
    assets,
    activeAssetId,
    setActiveAssetId,
    workspaceTypeFilter,
    setWorkspaceTypeFilter,
    driveSection,
    selectedWikiSpace,
    toggleStarAsset,
    setShareModalAssetId,
    getUserById,
  } = useAchilles();

  const [layout, setLayout] = useState<'grid' | 'list'>('list');
  const [searchQuery, setSearchQuery] = useState('');

  const activeAsset = activeAssetId ? assets.find((a) => a.id === activeAssetId) ?? null : null;

  const filteredAssets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return assets.filter((a) => {
      if (workspaceTypeFilter !== 'all' && a.type !== workspaceTypeFilter) return false;
      if (selectedWikiSpace && a.wikiSpace !== selectedWikiSpace) return false;
      if (driveSection === 'starred' && !a.starred) return false;
      if (driveSection === 'my-drive' && a.driveSection !== 'my-drive') return false;
      if (driveSection === 'shared-with-me' && a.driveSection !== 'shared-with-me') return false;
      if (driveSection === 'shared-drives' && a.driveSection !== 'shared-drives') return false;
      if (q && !a.title.toLowerCase().includes(q) && !a.folder.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [assets, workspaceTypeFilter, driveSection, selectedWikiSpace, searchQuery]);

  // Active Asset Interactive Editor/Preview
  if (activeAsset) {
    if (activeAsset.type === 'base') {
      return (
        <div className="h-full flex flex-col bg-background overflow-hidden">
          <BaseView asset={activeAsset} />
        </div>
      );
    }

    return (
      <div className="h-full flex flex-col bg-background overflow-hidden">
        {/* Unified Asset Header (flush h-14) */}
        <div className="h-14 px-5 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setActiveAssetId(null)}
              className="shrink-0"
            >
              <ArrowLeft className="h-4 w-4" />
              Files
            </Button>
            <AssetIcon type={activeAsset.type} size="sm" />
            <div className="min-w-0 flex flex-col justify-center">
              <div className="flex items-center gap-2">
                <h1 className="text-[15px] font-semibold leading-tight tracking-tight text-foreground truncate">
                  {activeAsset.title}
                </h1>
                {activeAsset.aiExcluded && (
                  <span className="inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300 shrink-0">
                    <Lock className="h-3 w-3" /> Confidential
                  </span>
                )}
              </div>
              <p className="text-xs leading-tight text-muted-foreground truncate tabular-nums mt-0.5">
                {activeAsset.folder} · Updated {activeAsset.updatedAt}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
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
            <Button
              variant="default"
              size="md"
              onClick={() => setShareModalAssetId(activeAsset.id)}
            >
              <Share2 className="h-4 w-4" />
              Share
              {activeAsset.linkAccess === 'guest' && <Globe className="h-3.5 w-3.5 opacity-85" />}
            </Button>
          </div>
        </div>

        {/* Route to appropriate asset engine */}
        {activeAsset.type === 'doc' && <DocView asset={activeAsset} />}
        {activeAsset.type === 'sheet' && <SheetView asset={activeAsset} />}
        {activeAsset.type === 'slide' && <SlideView asset={activeAsset} />}
        {activeAsset.type === 'form' && <FormView asset={activeAsset} />}
      </div>
    );
  }

  const sectionTitle = selectedWikiSpace
    ? selectedWikiSpace
    : driveSection === 'all'
      ? 'All Files'
      : driveSection === 'starred'
        ? 'Starred'
        : driveSection === 'my-drive'
          ? 'My Drive'
          : driveSection === 'shared-with-me'
            ? 'Shared with Me'
            : 'Shared Drives';

  return (
    <div className="h-full flex flex-col bg-background overflow-hidden">
      {/* Single-Bar Minimalist Header (h-14 flush with ContextSidebar) */}
      <div className="h-14 px-6 border-b border-border bg-background flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
            {sectionTitle}
          </h1>
          <span className="inline-flex items-center rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground shrink-0">
            <NumberFlow value={filteredAssets.length} />
          </span>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <div className="relative">
            <Search className="h-4 w-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search files..."
              className="h-9 w-48 sm:w-60 rounded-md border border-border bg-muted/40 pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:bg-background focus:border-primary/60 transition-colors"
            />
          </div>

          <Select
            value={workspaceTypeFilter}
            onValueChange={setWorkspaceTypeFilter}
            options={TYPE_FILTER_OPTIONS}
            aria-label="Filter by file type"
            className="w-32 sm:w-36"
          />

          {/* List / Grid Toggle */}
          <div className="h-9 inline-flex items-center rounded-md border border-border bg-muted/60 p-0.5 shrink-0">
            <Tooltip content="List view">
              <button
                type="button"
                onClick={() => setLayout('list')}
                aria-label="List view"
                className={`h-full px-2.5 rounded-[5px] inline-flex items-center justify-center transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97] ${
                  layout === 'list'
                    ? 'bg-background text-primary shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <List className="h-4 w-4" />
              </button>
            </Tooltip>
            <Tooltip content="Grid view">
              <button
                type="button"
                onClick={() => setLayout('grid')}
                aria-label="Grid view"
                className={`h-full px-2.5 rounded-[5px] inline-flex items-center justify-center transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97] ${
                  layout === 'grid'
                    ? 'bg-background text-primary shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <LayoutGrid className="h-4 w-4" />
              </button>
            </Tooltip>
          </div>
        </div>
      </div>

      {/* File Browser */}
      <div className="flex-1 overflow-y-auto px-6 py-4 pb-24">
        {filteredAssets.length === 0 ? (
          <div className="py-16 text-center text-sm text-muted-foreground">
            No files match this view. Try clearing your filter or switching folders.
          </div>
        ) : layout === 'list' ? (
          <div className="w-full">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-border text-xs font-medium text-muted-foreground">
                  <th className="py-2.5 pr-4 font-medium">Name</th>
                  <th className="py-2.5 px-4 font-medium w-48 hidden sm:table-cell">Owner</th>
                  <th className="py-2.5 px-4 font-medium w-36 hidden md:table-cell">Modified</th>
                  <th className="py-2.5 pl-4 font-medium w-28 text-right">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/70">
                {filteredAssets.map((a) => {
                  const owner = getUserById(a.ownerId);
                  return (
                    <tr
                      key={a.id}
                      onClick={() => setActiveAssetId(a.id)}
                      className="group hover:bg-muted/40 transition-colors duration-150 cursor-pointer"
                    >
                      <td className="py-3 pr-4">
                        <div className="flex items-center gap-3 min-w-0">
                          <AssetIcon type={a.type} size="sm" />
                          <span className="text-sm font-medium text-foreground truncate group-hover:text-primary transition-colors">
                            {a.title}
                          </span>
                        </div>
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
                        className="py-3 pl-4 text-right"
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
                          <Menu.Root>
                            <Menu.Trigger
                              aria-label="More actions"
                              className="h-8 w-8 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
                            >
                              <MoreHorizontal className="h-4 w-4" />
                            </Menu.Trigger>
                            <Menu.Portal>
                              <Menu.Positioner sideOffset={4} align="end" className="z-50">
                                <Menu.Popup className="w-40 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                                  <Menu.Item
                                    onClick={() => setActiveAssetId(a.id)}
                                    className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                                  >
                                    <ExternalLink className="h-4 w-4 text-muted-foreground" />
                                    <span>Open</span>
                                  </Menu.Item>
                                  <Menu.Item
                                    onClick={() => setShareModalAssetId(a.id)}
                                    className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                                  >
                                    <Share2 className="h-4 w-4 text-muted-foreground" />
                                    <span>Share</span>
                                  </Menu.Item>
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
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3.5">
            {filteredAssets.map((a) => {
              const owner = getUserById(a.ownerId);
              return (
                <div
                  key={a.id}
                  onClick={() => setActiveAssetId(a.id)}
                  className="group rounded-lg border border-border bg-card hover:border-primary/45 p-4 flex flex-col justify-between gap-3.5 transition-[border-color,background-color] duration-150 cursor-pointer"
                >
                  <div className="flex items-start justify-between gap-2">
                    <AssetIcon type={a.type} size="md" />
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity duration-150"
                    >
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
                    </div>
                  </div>

                  <div>
                    <h3 className="text-sm font-semibold text-foreground group-hover:text-primary transition-colors truncate">
                      {a.title}
                    </h3>
                    <div className="mt-2 flex items-center justify-between gap-2">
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
    </div>
  );
};
