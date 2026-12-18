import React, { useEffect, useRef } from 'react';
import { Menu, Search } from 'lucide-react';
import { useAccess } from '../../../api/AccessProvider';
import { useUnreadNotificationCount } from '../../../api/queries/useNotifications';
import { MAIL_FOLDER_LABEL } from '../../../modules/mail/mailFolders';
import { useAchilles } from '../../../store/AchillesContext';
import type { ModuleId } from '../../../types/achilles';
import { MODULE_TITLES, ProjectScopeMenu } from '../ProjectScopeMenu';
import { useAppUnread } from '../useAppUnread';
import { useShellModules } from '../useShellModules';
import { PAGE_SEARCH, usePageSearchOpen } from './pageSearch';
import { registerPhoneBarSlot, usePhoneBarTitleOverride } from './phoneBarSlot';
import { useMyPhoneBar } from './useMyPhoneBar';

/** Pages that follow the project scope; elsewhere the picker would only crowd the bar. */
const SCOPED: ModuleId[] = ['tasks', 'workspace', 'approvals'];

/** Floating round buttons, as on iOS: a frosted fill so they read over the Home art and over content. Colour comes from each button. */
export const FLOAT_BUTTON =
  'pointer-events-auto relative h-11 w-11 shrink-0 grid place-items-center rounded-full bg-background/80 backdrop-blur-xl shadow-(--float-shadow-sm) transition-transform duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] active:scale-[0.92] motion-reduce:transition-none cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring';

/**
 * The phone's top controls, with no bar behind them: the menu button (side drawer: profile,
 * notifications, the app's menu) on the left, Search on the right, and the page title between.
 * Copilot is reached from Home and Agents, not from here.
 * They float over the page; Home's greeting is its heading, so Home shows no title here.
 */
export const PhoneTitleBar: React.FC<{
  module: ModuleId | null;
  drawerOpen: boolean;
  onOpenDrawer: () => void;
  openerRef: React.RefObject<HTMLButtonElement | null>;
}> = ({
  module,
  drawerOpen,
  onOpenDrawer,
  openerRef,
}) => {
  const { appMode, mailFolder, setSearchOpen } = useAchilles();
  const { canAccess } = useAccess();
  const shellModules = useShellModules();
  const canNotify = canAccess('notifications');
  const unread = useUnreadNotificationCount({ enabled: canNotify }).data?.unreadCount ?? 0;
  // The module the shell shows, which falls back to the first open one when the chosen module is not accessible.
  const onPage = appMode === 'prototype' && module !== null && shellModules.includes(module);
  const inMail = onPage && module === 'mail';
  const pageTitle = inMail ? MAIL_FOLDER_LABEL[mailFolder] : onPage ? MODULE_TITLES[module] : 'Achilles';
  const pageName = usePhoneBarTitleOverride();
  const title = appMode === 'docs' ? 'Docs' : onPage && pageName ? pageName : pageTitle;
  const bar = useMyPhoneBar();
  const getUnread = useAppUnread();
  // An app the user took off the bar has nowhere else to show its unread count, so ☰ carries it.
  const hiddenUnread = [...bar.hidden].some((id) => getUnread(id) > 0);
  const pageSearch = onPage ? PAGE_SEARCH[module] : undefined;
  const pageSearching = usePageSearchOpen() && pageSearch !== undefined;
  const searchRef = useRef<HTMLButtonElement>(null);
  // A page's own search goes away with the Cancel that closed it, so focus would fall to the page.
  const wasSearching = useRef(false);
  useEffect(() => {
    if (wasSearching.current && !pageSearching && document.activeElement === document.body) {
      searchRef.current?.focus({ preventScroll: true });
    }
    wasSearching.current = pageSearching;
  }, [pageSearching]);
  const dot = (canNotify && unread > 0) || hiddenUnread;

  return (
    <header className="pointer-events-none absolute inset-x-0 top-0 z-30 pt-[env(safe-area-inset-top)]">
      <div className="h-14 px-3 flex items-center gap-2">
        <button
          ref={openerRef}
          type="button"
          onClick={onOpenDrawer}
          aria-expanded={drawerOpen}
          aria-haspopup="dialog"
          aria-label={
            canNotify && unread > 0
              ? `Open menu, ${unread} unread notifications`
              : hiddenUnread
                ? 'Open menu, a hidden app has unread messages'
                : 'Open menu'
          }
          className={`${FLOAT_BUTTON} text-foreground`}
        >
          <Menu aria-hidden="true" className="h-5 w-5" />
          {dot && (
            <span aria-hidden="true" className="absolute top-1.5 right-1.5 h-2.5 w-2.5 rounded-full bg-badge ring-2 ring-background" />
          )}
        </button>
        <div className="min-w-0 flex-1">
          {!(onPage && module === 'home') && (
            <h1
              className={
                onPage && (module === 'tasks' || module === 'approvals')
                  ? 'sr-only'
                  : 'truncate text-[20px] font-semibold tracking-tight text-foreground'
              }
            >
              {title}
            </h1>
          )}
        </div>
        {onPage && SCOPED.includes(module) && canAccess('tasks') && (
          <div className="pointer-events-auto min-w-0 shrink [&>div]:h-10 [&>div]:max-w-full">
            <ProjectScopeMenu />
          </div>
        )}
        {/* A page's own round buttons (Contacts' org chart and team menu) land here, left of Search. */}
        <div ref={registerPhoneBarSlot} className={`pointer-events-auto flex items-center gap-2 empty:hidden ${pageSearching ? 'invisible' : ''}`} />
        {/* Mail and Chat search themselves, so they need no access to the app-wide search. */}
        {(pageSearch || canAccess('search')) && (
          <button
            ref={searchRef}
            type="button"
            onClick={() => (pageSearch ? pageSearch.open() : setSearchOpen(true))}
            aria-label={pageSearch?.label ?? 'Search'}
            className={`${FLOAT_BUTTON} text-foreground ${pageSearching ? 'invisible' : ''}`}
          >
            <Search aria-hidden="true" className="h-5 w-5" />
          </button>
        )}
      </div>
    </header>
  );
};
