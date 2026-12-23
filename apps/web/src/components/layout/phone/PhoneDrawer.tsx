import React, { useEffect, useRef, useState } from 'react';
import { ChevronRight, Sparkles } from 'lucide-react';
import { Drawer } from 'vaul';
import { useAccess } from '../../../api/AccessProvider';
import { useAchilles } from '../../../store/AchillesContext';
import { PortalContainerContext } from '../../ui/portalContainer';
import { ContextSidebar } from '../ContextSidebar';
import { STATUS_LABELS, UserAvatar } from '../../ui/UserAvatar';
import { SidebarCreateSpaceDialog } from '../SidebarCreateSpaceDialog';
import type { ModuleId } from '../../../types/achilles';
import { TopBarNotificationCenter } from '../TopBarNotificationCenter';
import { useHasModuleMenu } from '../moduleMenus';
import { opensMenuAsSheet } from './phoneModuleMenu';
import { UnreadCount } from './PhoneBarPill';
import { PhoneProfilePage } from './PhoneProfilePage';
import { ignoreTapsAbove } from './overSheets';
import { useHiddenUnread, useOpenBarItem } from './useMyPhoneBar';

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
 * the open app's menu (folders, projects, filters, the same menu as the desktop sidebar). Your
 * name opens "You", the page with your status and settings. Opened from ☰ or by swiping right;
 * picking a menu entry closes it.
 */
export const PhoneDrawer: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The menu button, which gets focus back when the drawer closes. */
  openerRef: React.RefObject<HTMLButtonElement | null>;
}> = ({ open, onOpenChange, openerRef }) => {
  const { appMode, activeModule, currentUser, setCopilotOpen } = useAchilles();
  const hiddenUnread = useHiddenUnread();
  const openItem = useOpenBarItem();
  const [profileOpen, setProfileOpen] = useState(false);
  // The page lives over the drawer: whatever closes the drawer, such as browser back, closes it too.
  useEffect(() => {
    if (!open) setProfileOpen(false);
  }, [open]);
  const nameRowRef = useRef<HTMLButtonElement>(null);
  const openEntry = (id: ModuleId) => {
    setProfileOpen(false);
    onOpenChange(false);
    openItem(id);
  };
  const { canAccess } = useAccess();
  // Popovers inside portal here: the drawer is modal, so a popup portalled to <body> could not be clicked.
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  // Docs keeps the last app as `activeModule`, but has no menu of its own.
  const hasModuleMenu = useHasModuleMenu();
  const hasMenu = appMode !== 'docs' && opensMenuAsSheet(activeModule) && hasModuleMenu(activeModule);
  const [newSpaceOpen, setNewSpaceOpen] = useState(false);
  const canPresence = canAccess('presence');
  // The row under your name says your status first: it changes often, your role does not.
  const subtitle = [canPresence && STATUS_LABELS[currentUser.status], currentUser.role].filter(Boolean).join(' · ') || currentUser.email;

  return (
    <>
      <Drawer.Root open={open} onOpenChange={onOpenChange} direction="left" autoFocus>
        <Drawer.Portal>
          <Drawer.Overlay className="fixed inset-0 z-50 bg-black/40" />
          <Drawer.Content
            ref={setContainer}
            onPointerDownOutside={ignoreTapsAbove}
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
            <Drawer.Description className="sr-only">Your profile, notifications and this app's menu</Drawer.Description>
            <PortalContainerContext.Provider value={container}>
              <div className="shrink-0 px-2 pt-2 pb-2">
                <div className="flex items-center gap-1">
                  <button
                    ref={nameRowRef}
                    type="button"
                    aria-haspopup="dialog"
                    onClick={() => setProfileOpen(true)}
                    className="min-w-0 flex-1 h-14 flex items-center gap-2.5 rounded-2xl px-2 text-left outline-none transition-colors duration-150 active:bg-canvas-hover cursor-pointer focus-visible:bg-canvas-hover"
                  >
                    <UserAvatar user={currentUser} size="md" showPresence={canPresence} className="[&>span]:ring-sidebar" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[15px] font-semibold text-foreground">{currentUser.name}</span>
                      <span className="block truncate text-[13px] text-fg-3">{subtitle}</span>
                    </span>
                    {/* The dot on the menu button leads here, then to Bottom bar: a hidden app has unread messages. */}
                    <UnreadCount count={hiddenUnread} label="unread in hidden apps" />
                    <ChevronRight aria-hidden="true" className="h-[18px] w-[18px] shrink-0 text-fg-3" />
                  </button>
                  {canAccess('notifications') && (
                    <div className="shrink-0 [&_button]:h-10 [&_button]:w-10 [&_button]:rounded-full [&_button_svg]:h-5 [&_button_svg]:w-5">
                      <TopBarNotificationCenter onOpened={() => onOpenChange(false)} />
                    </div>
                  )}
                </div>
              </div>
              {/* Copilot has no button in the phone's top bar, so every app reaches it from here. */}
              {canAccess('copilot') && (
                <div className="shrink-0 px-2 pb-2">
                  <button
                    type="button"
                    onClick={() => {
                      onOpenChange(false);
                      setCopilotOpen(true);
                    }}
                    className="flex h-11 w-full cursor-pointer items-center gap-2.5 rounded-xl px-3 text-left text-[15px] font-medium text-foreground outline-none transition-colors duration-150 active:bg-canvas-hover focus-visible:bg-canvas-hover"
                  >
                    <Sparkles aria-hidden="true" className="h-[18px] w-[18px] shrink-0 text-ai" />
                    Copilot
                  </button>
                </div>
              )}
              {hasMenu && (
                <div
                  className="min-h-0 flex-1 overflow-y-auto border-t border-border"
                  onClickCapture={(e) => {
                    if (closesMenuSheet(e.target)) window.setTimeout(() => onOpenChange(false), 0);
                  }}
                >
                  <ContextSidebar sheet onNewSpace={() => setNewSpaceOpen(true)} className="!h-auto !w-full [&>aside]:!h-auto [&>aside]:!w-full [&>aside]:border-r-0" />
                </div>
              )}
            </PortalContainerContext.Provider>
            <PhoneProfilePage
              open={profileOpen}
              onOpenChange={setProfileOpen}
              onDone={() => {
                setProfileOpen(false);
                onOpenChange(false);
              }}
              onOpenEntry={openEntry}
              openerRef={nameRowRef}
            />
          </Drawer.Content>
        </Drawer.Portal>
      </Drawer.Root>
      {/* Outside the drawer, which is modal: a dialog over it could not be tapped. */}
      <SidebarCreateSpaceDialog open={newSpaceOpen} onOpenChange={setNewSpaceOpen} />
    </>
  );
};
