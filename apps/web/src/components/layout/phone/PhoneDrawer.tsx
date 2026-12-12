import React, { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Drawer } from 'vaul';
import { useAccess } from '../../../api/AccessProvider';
import { useAchilles } from '../../../store/AchillesContext';
import { PortalContainerContext } from '../../ui/portalContainer';
import { ContextSidebar } from '../ContextSidebar';
import { ProfileMenuItems } from '../ProfileMenuItems';
import { UserAvatar } from '../../ui/UserAvatar';
import { TopBarNotificationCenter } from '../TopBarNotificationCenter';
import { opensMenuAsSheet } from './phoneModuleMenu';
import { PhoneBarSettings } from './PhoneBarSettings';
import { useMyPhoneBar } from './PhoneTabBar';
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
 * the open app's menu (folders, projects, filters, the same menu as the desktop sidebar), then
 * the profile settings the rail's avatar menu holds on desktop. Opened from ☰ or by swiping
 * right; picking a menu entry closes it.
 */
export const PhoneDrawer: React.FC<{ open: boolean; onOpenChange: (open: boolean) => void }> = ({ open, onOpenChange }) => {
  const { appMode, activeModule, currentUser, setActiveModule, setAppMode, setHomeInConversation, setSearchOpen } = useAchilles();
  const bar = useMyPhoneBar();
  const [barPageOpen, setBarPageOpen] = useState(false);
  const openEntry = (id: BarItem) => {
    setBarPageOpen(false);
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
  const subtitle = [currentUser.role, currentUser.departmentName].filter(Boolean).join(' · ') || currentUser.email;

  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange} direction="left">
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <Drawer.Content
          ref={setContainer}
          className="fixed inset-y-0 left-0 z-50 flex w-[min(86vw,340px)] flex-col overflow-hidden rounded-r-[22px] bg-sidebar pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] outline-none"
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
                    <TopBarNotificationCenter />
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
                <ContextSidebar sheet className="!h-auto !w-full [&>aside]:!h-auto [&>aside]:!w-full [&>aside]:border-r-0" />
              )}
              <section aria-label="Settings" className={`px-2 py-2 ${hasMenu ? 'border-t border-border' : ''}`}>
                <ProfileMenuItems
                  size="drawer"
                  afterPresence={
                    <button
                      type="button"
                      aria-haspopup="dialog"
                      onClick={() => setBarPageOpen(true)}
                      className="w-full h-12 flex items-center gap-3 rounded-xl pl-3 pr-2 text-left text-[15px] text-foreground transition-colors duration-100 active:bg-canvas-hover cursor-pointer outline-none focus-visible:bg-canvas-hover"
                    >
                      <span className="flex-1">Bottom bar</span>
                      <span className="text-[14px] text-fg-3 tabular-nums">{bar.tabs.length} apps</span>
                      <ChevronRight aria-hidden="true" className="h-[18px] w-[18px] text-fg-3" />
                    </button>
                  }
                />
              </section>
            </div>
          </PortalContainerContext.Provider>
          <PhoneBarSettings open={barPageOpen} onOpenChange={setBarPageOpen} onOpenEntry={openEntry} />
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
};
