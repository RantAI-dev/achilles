import React, { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Drawer } from 'vaul';
import { useAccess } from '../../../api/AccessProvider';
import { useAchilles } from '../../../store/AchillesContext';
import { PortalContainerContext } from '../../ui/portalContainer';
import { ContextSidebar } from '../ContextSidebar';
import { STATUS_LABELS, UserAvatar } from '../../ui/UserAvatar';
import { TopBarNotificationCenter } from '../TopBarNotificationCenter';
import { opensMenuAsSheet } from './phoneModuleMenu';
import { PhoneProfilePage } from './PhoneProfilePage';
import { setMailSearchOpen } from '../../../modules/mail/mailSearchState';
import type { BarItem } from '../railPrefs';

/** A tap on one of these picks something, so the drawer closes; toggles and disclosure rows keep it open. */
export function closesMenuSheet(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const hit = target.closest('button, a, [role="menuitem"], [role="option"]');
  // The Bottom bar page portals to <body> but sits in the drawer's React tree, so its taps bubble here.
  if (!hit || hit.closest('[data-own-page]')) return false;
  if (hit.matches('[role="switch"], [role="checkbox"], [aria-expanded], [aria-haspopup], [data-keep-sheet]')) return false;
  return !hit.closest('[role="dialog"] [role="dialog"]');
}

/**
 * The phone's side drawer, in place of a top bar: who you are and notifications on top, then
 * the open app's menu (folders, projects, filters, the same menu as the desktop sidebar). Your
 * name opens "You", the page with your status and settings. Opened from ☰ or by swiping right;
 * picking a menu entry closes it.
 */
export const PhoneDrawer: React.FC<{ open: boolean; onOpenChange: (open: boolean) => void }> = ({ open, onOpenChange }) => {
  const { appMode, activeModule, currentUser, setActiveModule, setAppMode, setHomeInConversation, setSearchOpen } = useAchilles();
  const [profileOpen, setProfileOpen] = useState(false);
  const openEntry = (id: BarItem) => {
    setProfileOpen(false);
    onOpenChange(false);
    if (id === 'search') return appMode === 'prototype' && activeModule === 'mail' ? setMailSearchOpen(true) : setSearchOpen(true);
    setAppMode('prototype');
    setActiveModule(id);
    if (id === 'home') setHomeInConversation(false);
  };
  const { canAccess } = useAccess();
  // Popovers inside portal here: the drawer is modal, so a popup portalled to <body> could not be clicked.
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const hasMenu = opensMenuAsSheet(activeModule);
  const canPresence = canAccess('presence');
  // The row under your name says your status first: it changes often, your role does not.
  const subtitle = [canPresence && STATUS_LABELS[currentUser.status], currentUser.role].filter(Boolean).join(' · ') || currentUser.email;

  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange} direction="left">
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <Drawer.Content
          ref={setContainer}
          className="fixed inset-y-0 left-0 z-50 flex w-[min(86vw,340px)] flex-col overflow-hidden rounded-r-[22px] bg-sidebar pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] outline-none"
        >
          <Drawer.Title className="sr-only">Menu</Drawer.Title>
          <Drawer.Description className="sr-only">Your profile, notifications and this app's menu</Drawer.Description>
          <PortalContainerContext.Provider value={container}>
            <div className="shrink-0 px-2 pt-2 pb-2">
              <div className="flex items-center gap-1">
                <button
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
                  <ChevronRight aria-hidden="true" className="h-[18px] w-[18px] shrink-0 text-fg-3" />
                </button>
                {canAccess('notifications') && (
                  <div className="shrink-0 [&_button]:h-10 [&_button]:w-10 [&_button]:rounded-full [&_button_svg]:h-5 [&_button_svg]:w-5">
                    <TopBarNotificationCenter />
                  </div>
                )}
              </div>
            </div>
            {hasMenu && (
              <div
                className="min-h-0 flex-1 overflow-y-auto border-t border-border"
                onClickCapture={(e) => {
                  if (closesMenuSheet(e.target)) window.setTimeout(() => onOpenChange(false), 0);
                }}
              >
                <ContextSidebar sheet className="!h-auto !w-full [&>aside]:!h-auto [&>aside]:!w-full [&>aside]:border-r-0" />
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
          />
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
};
