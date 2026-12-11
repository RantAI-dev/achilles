import React, { useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { useAccess } from '../../api/AccessProvider';
import { getPersonaRoleBadge } from '../../lib/permissions';
import { useAchilles } from '../../store/AchillesContext';
import { usePortalContainer } from '../ui/portalContainer';
import { Tooltip } from '../ui/tooltip';
import { STATUS_LABELS, UserAvatar } from '../ui/UserAvatar';
import { ProfileMenuItems } from './ProfileMenuItems';

const SEPARATOR = 'my-1 -mx-1 h-px bg-border';

/** The one profile entry: the avatar at the bottom of the rail. Theme, presence, persona preview, docs and sign out live here. */
export const ProfileMenu: React.FC = () => {
  const container = usePortalContainer();
  const { currentUser, teams } = useAchilles();
  const { canAccess } = useAccess();
  const [open, setOpen] = useState(false);

  const canPresence = canAccess('presence');
  const personaBadge = getPersonaRoleBadge(currentUser, teams);
  const subtitle =
    [currentUser.role, currentUser.departmentName].filter(Boolean).join(' · ') ||
    currentUser.email;

  const tooltipContent = canPresence
    ? `${currentUser.name} · ${STATUS_LABELS[currentUser.status]}`
    : currentUser.name;

  const close = () => setOpen(false);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Tooltip content={tooltipContent} side="right" sideOffset={4} disabled={open}>
        <Popover.Trigger
          aria-label="Profile, theme and persona switcher"
          className="mt-1.5 h-10 w-10 shrink-0 grid place-items-center rounded-full transition-[box-shadow,transform] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] hover:shadow-[0_0_0_3px_var(--rail-on)] data-[popup-open]:shadow-[0_0_0_3px_var(--rail-on)] active:scale-[0.96] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <UserAvatar
            user={currentUser}
            size="sm"
            showPresence={canPresence}
            className="[&>div:first-child]:h-8 [&>div:first-child]:w-8 [&>div:first-child]:text-xs [&>span]:ring-canvas"
          />
        </Popover.Trigger>
      </Tooltip>

      <Popover.Portal container={container ?? undefined}>
        <Popover.Positioner side="top" align="start" sideOffset={8} alignOffset={4} collisionPadding={8} className="z-50">
          <Popover.Popup className="w-[288px] max-h-[calc(100vh-72px)] overflow-y-auto rounded-[10px] bg-popover text-popover-foreground p-1 outline-none shadow-[0_0_0_1px_var(--border),0_16px_40px_-12px_rgb(16_24_40/0.28),0_2px_6px_-2px_rgb(16_24_40/0.08)] origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.97] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.97]">
            <div className="flex items-center gap-2.5 p-2">
              <UserAvatar user={currentUser} size="md" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 min-w-0">
                  <p className="text-sm font-semibold text-foreground truncate">{currentUser.name}</p>
                  <span className="shrink-0 h-5 inline-flex items-center rounded-full bg-muted px-2 text-[11px] font-medium text-fg-2">
                    {personaBadge.label}
                  </span>
                </div>
                <p className="text-[12.5px] text-fg-3 truncate">{subtitle}</p>
              </div>
            </div>

            <div className={SEPARATOR} />

            <ProfileMenuItems onDone={close} />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
};
