import React from 'react';
import { Menu, Sparkles } from 'lucide-react';
import { useAccess } from '../../../api/AccessProvider';
import { useUnreadNotificationCount } from '../../../api/queries/useNotifications';
import { MAIL_FOLDER_LABEL } from '../../../modules/mail/mailFolders';
import { useAchilles } from '../../../store/AchillesContext';
import type { ModuleId } from '../../../types/achilles';
import { MODULE_TITLES, ProjectScopeMenu } from '../ProjectScopeMenu';
import { useAppUnread } from '../useAppUnread';
import { useShellModules } from '../useShellModules';
import { useMyPhoneBar } from './useMyPhoneBar';

/** Pages that follow the project scope; elsewhere the picker would only crowd the bar. */
const SCOPED: ModuleId[] = ['tasks', 'workspace'];

/** Floating round buttons, as on iOS: a frosted fill so they read over the Home art and over content. Colour comes from each button. */
const FLOAT_BUTTON =
  'pointer-events-auto relative h-11 w-11 shrink-0 grid place-items-center rounded-full bg-background/80 backdrop-blur-xl shadow-(--float-shadow-sm) transition-transform duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] active:scale-[0.92] motion-reduce:transition-none cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring';

/**
 * The phone's top controls, with no bar behind them: the menu button (side drawer: profile,
 * notifications, the app's menu) on the left, Copilot on the right, and the page title between.
 * Search lives in the tab bar.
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
  const { appMode, copilotOpen, mailFolder, setCopilotOpen } = useAchilles();
  const { canAccess } = useAccess();
  const shellModules = useShellModules();
  const canNotify = canAccess('notifications');
  const unread = useUnreadNotificationCount({ enabled: canNotify }).data?.unreadCount ?? 0;
  // The module the shell shows, which falls back to the first open one when the chosen module is not accessible.
  const onPage = appMode === 'prototype' && module !== null && shellModules.includes(module);
  const inMail = onPage && module === 'mail';
  const pageTitle = inMail ? MAIL_FOLDER_LABEL[mailFolder] : onPage ? MODULE_TITLES[module] : 'Achilles';
  const title = appMode === 'docs' ? 'Docs' : pageTitle;
  const bar = useMyPhoneBar();
  const getUnread = useAppUnread();
  // An app the user took off the bar has nowhere else to show its unread count, so ☰ carries it.
  const hiddenUnread = [...bar.hidden].some((id) => id !== 'search' && getUnread(id) > 0);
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
            <h1 className="truncate text-[20px] font-semibold tracking-tight text-foreground">{title}</h1>
          )}
        </div>
        {onPage && SCOPED.includes(module) && canAccess('tasks') && (
          <div className="pointer-events-auto shrink-0 [&>div]:h-10">
            <ProjectScopeMenu />
          </div>
        )}
        {canAccess('copilot') && (
          <button
            type="button"
            onClick={() => setCopilotOpen(true)}
            aria-label="Open Copilot"
            aria-expanded={copilotOpen}
            className={`${FLOAT_BUTTON} text-ai`}
          >
            <Sparkles aria-hidden="true" className="h-5 w-5" />
          </button>
        )}
      </div>
    </header>
  );
};
