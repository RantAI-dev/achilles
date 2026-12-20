import React from 'react';
import { Popover } from '@base-ui/react/popover';
import NumberFlow from '@number-flow/react';
import { Globe, Info, Lock, Settings, Users } from 'lucide-react';
import { SpaceIcon } from '../../../components/ui/SpaceIcon';
import { Tooltip } from '../../../components/ui/tooltip';
import type { SpaceResponse } from '../../../api/clients/workspace';
import type { DriveSection, Team, WorkspaceSpace } from '../../../types/achilles';

interface DriveTitleBarProps {
  driveSection: DriveSection;
  /** Whether a Space is selected, also while it loads or when it is not available. */
  inSpace: boolean;
  activeSpace: SpaceResponse | null;
  activeSpaceTeam: Team | null;
  canEditActiveSpace: boolean;
  /** Rows loaded so far; `hasMore` adds the `+` while further pages exist. */
  itemCount: number;
  hasMore: boolean;
  onOpenSpaceSettings: () => void;
}

/** Left half of the Drive header: the section or space name, its count, and the space badges. */
export const DriveTitleBar: React.FC<DriveTitleBarProps> = ({
  driveSection,
  inSpace,
  activeSpace,
  activeSpaceTeam,
  canEditActiveSpace,
  itemCount,
  hasMore,
  onOpenSpaceSettings,
}) => {
  const sectionTitle = activeSpace
    ? activeSpace.name
    : inSpace
      ? 'Space'
      : driveSection === 'trash'
        ? 'Trash'
        : driveSection === 'starred'
          ? 'Starred'
          : driveSection === 'my-drive'
            ? 'My Drive'
            : driveSection === 'shared-with-me'
              ? 'Shared with Me'
              : 'Recent';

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
    <div className="flex items-center gap-2.5 min-w-0">
      {activeSpace && (
        <div className="h-7 w-7 rounded-md border border-border bg-muted/50 text-foreground flex items-center justify-center shrink-0">
          <SpaceIcon
            icon={activeSpace.icon as WorkspaceSpace['icon']}
            className="h-3.5 w-3.5 text-muted-foreground"
          />
        </div>
      )}
      <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
        {sectionTitle}
      </h1>
      {/* No count while a selected Space is unavailable or still loading: the rows behind
          it then belong to another Space, so any number here would be stale. */}
      {!(inSpace && !activeSpace) && (
        <span className="inline-flex items-center rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground shrink-0">
          <NumberFlow value={itemCount} />
          {hasMore && <span>+</span>}
        </span>
      )}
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
                          Owned by <strong className="font-medium text-foreground">{activeSpaceTeam.name}</strong> (@{activeSpaceTeam.handle})
                        </span>
                      ) : (
                        <span>Restricted Space</span>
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
          {activeSpace.access.canManage && (
            <Tooltip content="Space settings">
              <button
                type="button"
                onClick={onOpenSpaceSettings}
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
  );
};
