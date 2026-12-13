import React from 'react';
import { Menu, Search } from 'lucide-react';
import { useAccess } from '../../../api/AccessProvider';
import { useUnreadNotificationCount } from '../../../api/queries/useNotifications';
import { MAIL_FOLDER_LABEL } from '../../../modules/mail/mailFolders';
import { setMailSearchOpen } from '../../../modules/mail/mailSearchState';
import { useAchilles } from '../../../store/AchillesContext';
import type { ModuleId } from '../../../types/achilles';
import { MODULE_TITLES, ProjectScopeMenu } from '../ProjectScopeMenu';
import { useShellModules } from '../useShellModules';

/** Pages that follow the project scope; elsewhere the picker would only crowd the bar. */
const SCOPED: ModuleId[] = ['tasks', 'workspace'];

/** Floating round buttons, as on iOS: a frosted fill so they read over the Home art and over content. */
const FLOAT_BUTTON =
  'pointer-events-auto relative h-11 w-11 shrink-0 grid place-items-center rounded-full bg-background/80 text-foreground backdrop-blur-xl shadow-(--float-shadow-sm) transition-transform duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] active:scale-[0.92] motion-reduce:transition-none cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring';

/**
 * The phone's top controls, with no bar behind them: the menu button (side drawer: profile,
 * notifications, the app's menu) on the left, search on the right, and the page title between.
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
  const title = appMode === 'docs' ? 'Docs' : pageTitle;

  return (
    <header className="pointer-events-none absolute inset-x-0 top-0 z-30 pt-[env(safe-area-inset-top)]">
      <div className="h-14 px-3 flex items-center gap-2">
        <button
          ref={openerRef}
          type="button"
          onClick={onOpenDrawer}
          aria-expanded={drawerOpen}
          aria-haspopup="dialog"
          aria-label={canNotify && unread > 0 ? `Open menu, ${unread} unread notifications` : 'Open menu'}
          className={FLOAT_BUTTON}
        >
          <Menu aria-hidden="true" className="h-5 w-5" />
          {canNotify && unread > 0 && (
            <span aria-hidden="true" className="absolute top-1.5 right-1.5 h-2.5 w-2.5 rounded-full bg-badge ring-2 ring-background" />
          )}
        </button>
        <div className="min-w-0 flex-1">
          {!(onPage && module === 'home') && (
            <h1 className="truncate text-[20px] font-semibold tracking-tight text-foreground">{title}</h1>
          )}
        </div>
        {onPage && SCOPED.includes(module) && canAccess('tasks') && (
          <div className="pointer-events-auto shrink-0 [&>div]:h-10">
            <ProjectScopeMenu />
          </div>
        )}
        {canAccess('search') && (
          <button
            type="button"
            // In Mail, search searches mail, as Gmail's does; elsewhere it opens the app-wide search.
            onClick={() => (inMail ? setMailSearchOpen(true) : setSearchOpen(true))}
            aria-label={inMail ? 'Search mail' : 'Search or jump to…'}
            className={FLOAT_BUTTON}
          >
            <Search aria-hidden="true" className="h-5 w-5" />
          </button>
        )}
      </div>
    </header>
  );
};
