import React from 'react';
import {
  Bot,
  Calendar,
  CheckCircle2,
  CheckSquare,
  FolderKanban,
  Home,
  Mail,
  MessageSquare,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Shield,
  Sun,
  Users,
  Video,
} from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useConversations } from '../../modules/chat/state/useChat';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { useAchilles } from '../../store/AchillesContext';
import type { ModuleId } from '../../types/achilles';
import { Tooltip } from '../ui/tooltip';
import { ProfileMenu } from './ProfileMenu';
import { QuickCreateMenu } from './QuickCreateMenu';
import { useShellModules } from './useShellModules';

interface NavItem {
  id: ModuleId;
  label: string;
  Icon: React.FC<{ className?: string }>;
}

const PRIMARY_ITEMS: NavItem[] = [
  { id: 'home', label: 'Home', Icon: Home },
  { id: 'agents', label: 'Agents', Icon: Bot },
  { id: 'chat', label: 'Chat', Icon: MessageSquare },
  { id: 'mail', label: 'Mail', Icon: Mail },
  { id: 'calendar', label: 'Calendar', Icon: Calendar },
  { id: 'meetings', label: 'Meetings', Icon: Video },
  { id: 'workspace', label: 'Workspace', Icon: FolderKanban },
  { id: 'tasks', label: 'Tasks', Icon: CheckSquare },
  { id: 'approvals', label: 'Approvals', Icon: CheckCircle2 },
  { id: 'contacts', label: 'Contacts', Icon: Users },
];

const ADMIN_ITEM: NavItem = { id: 'admin', label: 'Admin', Icon: Shield };

export const AppRail: React.FC = () => {
  const {
    activeModule,
    setActiveModule,
    navExpanded: navExpandedPreference,
    toggleNavExpanded,
    darkMode,
    toggleDarkMode,
    organization,
    setSearchOpen,
    unreadMailCount,
    openTasksCount,
    pendingApprovalsCount,
  } = useAchilles();
  // Below md the rail stays icon-only so a 390px screen keeps room for the module.
  const isNarrow = useMediaQuery('(max-width: 767px)');
  const navExpanded = navExpandedPreference && !isNarrow;
  const { canAccess } = useAccess();
  const shellModules = useShellModules();
  const { data: conversations = [] } = useConversations();
  const unreadChatCount = conversations.reduce((sum, c) => sum + c.unreadCount, 0);

  const canSearch = canAccess('search');
  const visiblePrimaryItems = PRIMARY_ITEMS.filter((item) => shellModules.includes(item.id));
  const showAdmin = shellModules.includes('admin');

  const getBadge = (id: ModuleId): number | undefined => {
    if (id === 'chat' && unreadChatCount > 0) return unreadChatCount;
    if (id === 'mail' && unreadMailCount > 0) return unreadMailCount;
    if (id === 'tasks' && openTasksCount > 0) return openTasksCount;
    if (id === 'approvals' && pendingApprovalsCount > 0) return pendingApprovalsCount;
    return undefined;
  };

  const renderNavItem = ({ id, label, Icon }: NavItem) => {
    const active = activeModule === id;
    const badge = getBadge(id);
    const isAlertCounter = id === 'chat' || id === 'mail';

    if (navExpanded) {
      return (
        <button
          key={id}
          type="button"
          onClick={() => setActiveModule(id)}
          className={`h-9 w-full px-2.5 rounded-lg flex items-center gap-2.5 text-sm transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
            active
              ? 'bg-primary/12 text-primary font-medium'
              : 'text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground font-normal'
          }`}
        >
          <Icon className="h-[18px] w-[18px] shrink-0" />
          <span className="truncate flex-1 text-left">{label}</span>
          {badge !== undefined && (
            <span
              className={`h-5 min-w-5 px-1.5 rounded-full text-[11px] tabular-nums flex items-center justify-center shrink-0 ${
                isAlertCounter
                  ? 'font-semibold bg-destructive text-white'
                  : 'font-medium bg-foreground/10 text-muted-foreground'
              }`}
            >
              {badge}
            </span>
          )}
        </button>
      );
    }

    return (
      <Tooltip key={id} content={label} side="right">
        <button
          type="button"
          onClick={() => setActiveModule(id)}
          aria-label={label}
          className={`relative h-10 w-10 mx-auto rounded-lg flex items-center justify-center transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
            active
              ? 'bg-primary/12 text-primary'
              : 'text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground'
          }`}
        >
          <Icon className="h-[19px] w-[19px] shrink-0" />
          {badge !== undefined && (
            <span
              className={`absolute top-1 right-1 h-4 min-w-4 px-1 rounded-full text-[10px] font-semibold tabular-nums ring-2 ring-sidebar flex items-center justify-center ${
                isAlertCounter
                  ? 'bg-destructive text-white'
                  : 'bg-foreground/15 text-foreground'
              }`}
            >
              {badge}
            </span>
          )}
        </button>
      </Tooltip>
    );
  };

  return (
    <aside
      className={`${
        navExpanded ? 'w-[220px]' : 'w-[64px]'
      } shrink-0 border-r border-sidebar-border bg-sidebar flex flex-col justify-between select-none z-20 transition-[width] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]`}
    >
      {/* Top Header Area */}
      {navExpanded ? (
        <div className="px-3 pt-3 pb-2 space-y-2.5 shrink-0">
          <div className="flex items-center justify-between">
            <ProfileMenu />
            <div className="flex items-center gap-1">
              <QuickCreateMenu navExpanded />
              <Tooltip content="Collapse sidebar" side="right">
                <button
                  type="button"
                  onClick={toggleNavExpanded}
                  aria-label="Collapse sidebar"
                  className="h-8 w-8 rounded-lg inline-flex items-center justify-center text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <PanelLeftClose className="h-[18px] w-[18px]" />
                </button>
              </Tooltip>
            </div>
          </div>

          {canSearch && (
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              className="h-9 w-full rounded-lg border border-border bg-muted/50 hover:bg-muted/80 px-2.5 flex items-center gap-2 text-sm text-muted-foreground transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <Search className="h-4 w-4 shrink-0" />
              <span className="truncate flex-1 text-left">Search</span>
              <kbd className="inline-flex items-center rounded border border-border bg-background/80 px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground shrink-0">
                ⌘K
              </kbd>
            </button>
          )}
        </div>
      ) : (
        <div className="px-2 pt-3 pb-2 flex flex-col items-center gap-2 shrink-0">
          <ProfileMenu />
          <QuickCreateMenu navExpanded={false} />
          {canSearch && (
            <Tooltip content="Search workspace" shortcut="⌘K" side="right">
              <button
                type="button"
                onClick={() => setSearchOpen(true)}
                aria-label="Search workspace"
                className="h-9 w-9 rounded-lg border border-border bg-muted/50 hover:bg-muted/80 inline-flex items-center justify-center text-muted-foreground hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <Search className="h-4 w-4 shrink-0" />
              </button>
            </Tooltip>
          )}
        </div>
      )}

      {/* Middle Navigation List */}
      <nav
        aria-label="Primary navigation"
        className="flex-1 overflow-y-auto overflow-x-hidden px-2 py-1 space-y-0.5"
      >
        {visiblePrimaryItems.map(renderNavItem)}
        {showAdmin && (
          <>
            {visiblePrimaryItems.length > 0 && (
              <div className="my-1.5 mx-1 border-t border-sidebar-border/80" />
            )}
            {renderNavItem(ADMIN_ITEM)}
          </>
        )}
      </nav>

      {/* Bottom Workspace Footer Card */}
      <div className="border-t border-sidebar-border px-2.5 py-2.5 shrink-0">
        {navExpanded ? (
          <div className="rounded-lg border border-border/80 bg-background/80 px-2.5 py-2 flex items-center justify-between gap-2 shadow-2xs">
            <div className="flex items-center gap-2 min-w-0">
              <div className="h-6 w-6 rounded-md bg-[#050a30] text-white dark:bg-primary dark:text-primary-foreground text-xs font-bold flex items-center justify-center shrink-0">
                {organization.monogram}
              </div>
              <span className="text-sm font-medium text-foreground truncate">{organization.name}</span>
            </div>
            <Tooltip
              content={darkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
              side="right"
            >
              <button
                type="button"
                onClick={toggleDarkMode}
                aria-label={darkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
                className="h-7 w-7 rounded-md inline-flex items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer shrink-0 outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                {darkMode ? (
                  <Sun className="h-4 w-4 text-amber-400" />
                ) : (
                  <Moon className="h-4 w-4" />
                )}
              </button>
            </Tooltip>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-1.5">
            <Tooltip
              content={darkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
              side="right"
            >
              <button
                type="button"
                onClick={toggleDarkMode}
                aria-label={darkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
                className="h-9 w-9 rounded-lg inline-flex items-center justify-center text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                {darkMode ? (
                  <Sun className="h-[18px] w-[18px] text-amber-400" />
                ) : (
                  <Moon className="h-[18px] w-[18px]" />
                )}
              </button>
            </Tooltip>
            <Tooltip content="Expand sidebar" side="right">
              <button
                type="button"
                onClick={toggleNavExpanded}
                aria-label="Expand sidebar"
                className="h-9 w-9 rounded-lg inline-flex items-center justify-center text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <PanelLeftOpen className="h-[18px] w-[18px]" />
              </button>
            </Tooltip>
          </div>
        )}
      </div>
    </aside>
  );
};
