import React, { useState } from 'react';
import { Clock, HardDrive, Lock, Star, Trash2, Users } from 'lucide-react';
import {
  useWorkspaceSettings,
  useWorkspaceSpaces,
} from '../../api/queries/useWorkspaceSpaces';
import { DriveStorageBar } from '../../modules/workspace/drive/DriveStorageBar';
import { leaveShareLinkOpener } from '../../modules/workspace/shareLinkOpened';
import { useAchilles } from '../../store/AchillesContext';
import type { DriveSection, WorkspaceSpace } from '../../types/achilles';
import { SpaceIcon } from '../ui/SpaceIcon';
import { SidebarCreateSpaceDialog } from './SidebarCreateSpaceDialog';
import { SidebarSectionAddButton } from './SidebarSectionAddButton';

/** The Drive entries, in menu order. `all` is Recent: its label and rows changed, the value did not. */
const DRIVE_ENTRIES: { id: DriveSection; label: string; Icon: React.FC<{ className?: string }> }[] = [
  { id: 'all', label: 'Recent', Icon: Clock },
  { id: 'my-drive', label: 'My Drive', Icon: HardDrive },
  { id: 'shared-with-me', label: 'Shared with Me', Icon: Users },
  { id: 'starred', label: 'Starred', Icon: Star },
  { id: 'trash', label: 'Trash', Icon: Trash2 },
];

/**
 * The Workspace menu: the Drive sections, then the Spaces the server returns, in its order.
 * `onNewSpace` is the phone drawer's: it closes the drawer and shows the dialog on the page.
 * Without it (the desktop sidebar) this section shows the dialog itself.
 */
export const WorkspaceSidebarSection: React.FC<{ onNewSpace?: () => void }> = ({ onNewSpace }) => {
  const {
    currentUser,
    driveSection,
    setDriveSection,
    selectedSpaceId,
    setSelectedSpaceId,
    setActiveAssetId,
  } = useAchilles();
  const spacesQuery = useWorkspaceSpaces();
  const settingsQuery = useWorkspaceSettings();
  // Hidden while the policy read is in flight; shown only when the server says this caller may create.
  const canCreateSpace = settingsQuery.data?.canCreateSpace === true;
  const [createOpen, setCreateOpen] = useState(false);

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {/* The breadcrumb shows the module name; this heading names the menu for screen readers. */}
      <h2 className="sr-only">Workspace</h2>

      <div className="flex-1 px-2 pt-1 pb-2 overflow-y-auto scroll-fade-y">
        <p className="px-2 pt-2 mb-1.5 text-xs font-medium text-fg-3">Drive</p>
        <div className="space-y-0.5 mb-5">
          {DRIVE_ENTRIES.map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                leaveShareLinkOpener();
                setDriveSection(id);
                setSelectedSpaceId(null);
                setActiveAssetId(null);
              }}
              className={`w-full h-8 flex items-center gap-2.5 rounded-lg px-2 text-[13.5px] transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                driveSection === id && !selectedSpaceId
                  ? 'bg-brand-soft text-brand-text font-medium'
                  : 'text-fg-2 font-medium hover:bg-sidebar-accent hover:text-foreground'
              }`}
            >
              <Icon className="h-4 w-4 opacity-75" />
              <span>{label}</span>
            </button>
          ))}
        </div>

        <div className="px-2 pt-2 mb-1.5 flex items-center justify-between">
          <p className="text-xs font-medium text-muted-foreground">Spaces</p>
          {canCreateSpace && (
            <SidebarSectionAddButton
              tooltip="New Space"
              onClick={() => (onNewSpace ? onNewSpace() : setCreateOpen(true))}
            />
          )}
        </div>
        <div className="space-y-0.5">
          {spacesQuery.isPending ? null : spacesQuery.isError ? (
            <div className="px-2 py-1.5 space-y-1">
              <p className="text-xs text-muted-foreground">Could not load Spaces.</p>
              <button
                type="button"
                onClick={() => void spacesQuery.refetch()}
                className="text-xs font-medium text-primary hover:underline cursor-pointer"
              >
                Try again
              </button>
            </div>
          ) : (
            (spacesQuery.data ?? []).map((space) => {
              const active = selectedSpaceId === space.id;
              return (
                <button
                  key={space.id}
                  type="button"
                  onClick={() => {
                    setSelectedSpaceId(space.id);
                    setDriveSection('wiki');
                    setActiveAssetId(null);
                  }}
                  className={`w-full h-8 flex items-center gap-2 rounded-lg px-2 text-[13.5px] transition-[background-color,color,opacity,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                    active
                      ? 'bg-brand-soft text-brand-text font-medium'
                      : 'text-fg-2 font-medium hover:bg-sidebar-accent hover:text-foreground'
                  }`}
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <SpaceIcon
                      icon={space.icon as WorkspaceSpace['icon']}
                      className="h-4 w-4 opacity-75 shrink-0"
                    />
                    <span className="truncate">{space.name}</span>
                    {space.visibility === 'private' && (
                      <Lock className="h-3 w-3 opacity-60 shrink-0" />
                    )}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
      <DriveStorageBar enabled={currentUser.orgRole !== 'guest'} />
      {!onNewSpace && <SidebarCreateSpaceDialog open={createOpen} onOpenChange={setCreateOpen} />}
    </div>
  );
};
