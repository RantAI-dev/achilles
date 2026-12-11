import React, { useState } from 'react';
import { Drawer } from 'vaul';
import { useAccess } from '../../../api/AccessProvider';
import { useAchilles } from '../../../store/AchillesContext';
import { PortalContainerContext } from '../../ui/portalContainer';
import { ContextSidebar } from '../ContextSidebar';
import { UserAvatar } from '../../ui/UserAvatar';
import { ProfileMenuItems } from '../ProfileMenuItems';
import { SidebarCreateSpaceDialog } from '../SidebarCreateSpaceDialog';
import { TopBarNotificationCenter } from '../TopBarNotificationCenter';
import { opensMenuAsSheet } from './phoneModuleMenu';

/**
 * A tap on one of these picks something, so the drawer closes; toggles and disclosure rows keep it
 * open, and so do a select's options, which only filter the menu.
 */
export function closesMenuSheet(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const hit = target.closest('button, a, [role="menuitem"]');
  if (!hit) return false;
  if (hit.matches('[role="switch"], [role="checkbox"], [aria-expanded], [aria-haspopup], [data-keep-sheet]')) return false;
  return !hit.closest('[role="dialog"] [role="dialog"]');
}

/**
 * The phone's side drawer, in place of a top bar: who you are and notifications on top, then
 * the open app's menu (folders, projects, filters, the same menu as the desktop sidebar), then
 * the profile settings the rail's avatar menu holds on desktop. Opened from ☰ or by swiping
 * right; picking a menu entry closes it.
 */
export const PhoneDrawer: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The menu button, which gets focus back when the drawer closes. */
  openerRef: React.RefObject<HTMLButtonElement | null>;
}> = ({ open, onOpenChange, openerRef }) => {
  const { appMode, activeModule, currentUser } = useAchilles();
  const { canAccess } = useAccess();
  // Popovers inside portal here: the drawer is modal, so a popup portalled to <body> could not be clicked.
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  // Docs keeps the last app as `activeModule`, but has no menu of its own.
  const hasMenu = appMode !== 'docs' && opensMenuAsSheet(activeModule);
  const [newSpaceOpen, setNewSpaceOpen] = useState(false);
  const subtitle = [currentUser.role, currentUser.departmentName].filter(Boolean).join(' · ') || currentUser.email;

  return (
    <>
      <Drawer.Root open={open} onOpenChange={onOpenChange} direction="left" autoFocus>
        <Drawer.Portal>
          <Drawer.Overlay className="fixed inset-0 z-50 bg-black/40" />
          <Drawer.Content
            ref={setContainer}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              if (document.activeElement !== document.body) return;
              // A dialog the menu opened (New Space, New project) could not take focus from the modal drawer.
              const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
              (dialog ?? openerRef.current)?.focus({ preventScroll: true });
            }}
            className="fixed inset-y-0 left-0 z-50 flex w-[min(86vw,340px)] flex-col overflow-hidden rounded-r-[22px] bg-sidebar pt-[env(safe-area-inset-top)] pl-[env(safe-area-inset-left)] pb-[env(safe-area-inset-bottom)] outline-none"
          >
            <Drawer.Title className="sr-only">Menu</Drawer.Title>
            <Drawer.Description className="sr-only">Notifications, this app's menu and your settings</Drawer.Description>
            <PortalContainerContext.Provider value={container}>
              <div className="shrink-0 px-2 pt-2 pb-2">
                <div className="flex items-center gap-1">
                  <div className="min-w-0 flex-1 h-14 flex items-center gap-2.5 px-2">
                    <UserAvatar user={currentUser} size="md" showPresence={canAccess('presence')} className="[&>span]:ring-sidebar" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[15px] font-semibold text-foreground">{currentUser.name}</span>
                      <span className="block truncate text-[13px] text-fg-3">{subtitle}</span>
                    </span>
                  </div>
                  {canAccess('notifications') && (
                    <div className="shrink-0 [&_button]:h-10 [&_button]:w-10 [&_button]:rounded-full [&_button_svg]:h-5 [&_button_svg]:w-5">
                      <TopBarNotificationCenter onOpened={() => onOpenChange(false)} />
                    </div>
                  )}
                </div>
              </div>
              <div
                className="min-h-0 flex-1 overflow-y-auto border-t border-border"
                onClickCapture={(e) => {
                  if (closesMenuSheet(e.target)) window.setTimeout(() => onOpenChange(false), 0);
                }}
              >
                {hasMenu && (
                  <ContextSidebar sheet onNewSpace={() => setNewSpaceOpen(true)} className="!h-auto !w-full [&>aside]:!h-auto [&>aside]:!w-full [&>aside]:border-r-0" />
                )}
                <section aria-label="Settings" className={`px-2 py-2 ${hasMenu ? 'border-t border-border' : ''}`}>
                  <ProfileMenuItems size="drawer" />
                </section>
              </div>
            </PortalContainerContext.Provider>
          </Drawer.Content>
        </Drawer.Portal>
      </Drawer.Root>
      {/* Outside the drawer, which is modal: a dialog over it could not be tapped. */}
      <SidebarCreateSpaceDialog open={newSpaceOpen} onOpenChange={setNewSpaceOpen} />
    </>
  );
};
