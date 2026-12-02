import React, { useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import { Popover } from '@base-ui/react/popover';
import {
  Bot,
  Calendar,
  Check,
  CheckCircle2,
  CheckSquare,
  ClipboardList,
  Database,
  FileSpreadsheet,
  FileText,
  FolderKanban,
  Home,
  Mail,
  MessageSquare,
  MessageSquarePlus,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  PlusCircle,
  Presentation,
  RotateCcw,
  Search,
  Shield,
  Sun,
  Users,
  UsersRound,
  Video,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type { ModuleId, PresenceStatus, Team, UserProfile } from '../../types/achilles';
import {
  canAccessAdminConsole,
  getAllowedAgentVisibilities,
  getPersonaRoleBadge,
  isAnyTeamLead,
} from '../../lib/permissions';
import { Tooltip } from '../ui/tooltip';
import { STATUS_LABELS, UserAvatar } from '../ui/UserAvatar';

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

/** Derives the RBAC preview tag and subtitle from the user record itself. */
const getPersonaPresetMeta = (
  user: UserProfile,
  teams: Team[]
): { tag: string; detail: string } => {
  const tag =
    user.orgRole === 'owner'
      ? 'Org Owner'
      : user.orgRole === 'admin'
        ? 'Org Admin'
        : user.orgRole === 'guest'
          ? 'External Guest'
          : isAnyTeamLead(user.id, teams)
            ? 'Team Lead'
            : 'Member';
  return { tag, detail: `${user.role} · ${user.departmentName}` };
};

export const AppRail: React.FC = () => {
  const {
    activeModule,
    setActiveModule,
    navExpanded,
    toggleNavExpanded,
    darkMode,
    toggleDarkMode,
    organization,
    currentUser,
    switchCurrentUser,
    users,
    teams,
    isDemoMode,
    resetDemoData,
    setCurrentUserStatus,
    setSearchOpen,
    createWorkspaceAsset,
    openBaseTemplateModal,
    openCreateGroupModal,
    openStartDmModal,
    openComposeMail,
    setAgentDialogOpen,
    setCreateIssueModalOpen,
    setCreateEventModalOpen,
    setCreateMeetingModalOpen,
    setCreateApprovalModalOpen,
    unreadChatCount,
    unreadMailCount,
    openTasksCount,
    pendingApprovalsCount,
  } = useAchilles();
  const [statusMenuOpen, setStatusMenuOpen] = useState(false);

  const canAccessAdmin = canAccessAdminConsole(currentUser);
  const personaBadge = getPersonaRoleBadge(currentUser, teams);
  const canCreateAgent = getAllowedAgentVisibilities(currentUser, teams).length > 0;
  const isGuest = currentUser.orgRole === 'guest';

  const badgeToneClass =
    personaBadge.kind === 'admin'
      ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 border-emerald-500/25'
      : personaBadge.kind === 'lead'
        ? 'bg-amber-500/12 text-amber-700 dark:text-amber-400 border-amber-500/25'
        : personaBadge.kind === 'guest'
          ? 'bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/30'
          : 'bg-muted text-muted-foreground border-border';

  const getBadge = (id: ModuleId): number | undefined => {
    if (id === 'chat' && unreadChatCount > 0) return unreadChatCount;
    if (id === 'mail' && unreadMailCount > 0) return unreadMailCount;
    if (id === 'tasks' && openTasksCount > 0) return openTasksCount;
    if (id === 'approvals' && pendingApprovalsCount > 0) return pendingApprovalsCount;
    return undefined;
  };

  const presenceMenu = (
    <Popover.Root open={statusMenuOpen} onOpenChange={setStatusMenuOpen}>
      <Tooltip
        content={`${currentUser.name} · ${personaBadge.label} (${STATUS_LABELS[currentUser.status]})`}
        side="right"
      >
        <Popover.Trigger
          aria-label="Profile status and RBAC persona switcher"
          className="p-0.5 rounded-full hover:ring-2 hover:ring-primary/30 transition-[transform,box-shadow] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97] outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <UserAvatar user={currentUser} size="sm" showPresence />
        </Popover.Trigger>
      </Tooltip>

      <Popover.Portal>
        <Popover.Positioner side="right" align="start" sideOffset={10} className="z-50">
          <Popover.Popup className="w-72 rounded-xl border border-border bg-popover text-popover-foreground shadow-lg p-2 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
            <div className="px-2 py-1.5 border-b border-border mb-1.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-semibold text-foreground truncate">{currentUser.name}</p>
                <span
                  className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badgeToneClass}`}
                >
                  {personaBadge.label}
                </span>
              </div>
              <p className="text-xs text-muted-foreground truncate mt-0.5">
                {currentUser.role} · {currentUser.departmentName}
              </p>
            </div>

            <p className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Set Presence
            </p>
            <div className="grid grid-cols-2 gap-1 mb-2">
              {(['available', 'in_meeting', 'busy', 'ooo'] as PresenceStatus[]).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => {
                    setCurrentUserStatus(st);
                    setStatusMenuOpen(false);
                  }}
                  className={`flex items-center justify-between rounded-md px-2 py-1.5 text-xs transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer ${
                    currentUser.status === st
                      ? 'bg-primary/10 text-primary font-medium'
                      : 'text-foreground hover:bg-accent'
                  }`}
                >
                  <span className="truncate">{STATUS_LABELS[st]}</span>
                  {currentUser.status === st && (
                    <span className="h-1.5 w-1.5 rounded-full bg-primary shrink-0" />
                  )}
                </button>
              ))}
            </div>

            {isDemoMode && (
              <>
                <div className="my-1.5 border-t border-border" />

                <p className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Preview as Role (RBAC Test)
                </p>
                <div className="space-y-0.5">
                  {users.map((persona) => {
                    const active = currentUser.id === persona.id;
                    const meta = getPersonaPresetMeta(persona, teams);
                    return (
                      <button
                        key={persona.id}
                        type="button"
                        onClick={() => {
                          switchCurrentUser(persona.id);
                          setStatusMenuOpen(false);
                        }}
                        className={`w-full flex items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                          active ? 'bg-primary/10' : 'hover:bg-accent'
                        }`}
                      >
                        <UserAvatar user={persona} size="xs" />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`text-xs font-medium truncate ${
                                active ? 'text-primary' : 'text-foreground'
                              }`}
                            >
                              {persona.name}
                            </span>
                            <span className="text-[10px] font-medium text-muted-foreground shrink-0">
                              · {meta.tag}
                            </span>
                          </div>
                          <p className="text-[10px] text-muted-foreground truncate">{meta.detail}</p>
                        </div>
                        {active && <Check className="h-3.5 w-3.5 text-primary shrink-0" />}
                      </button>
                    );
                  })}
                </div>

                <div className="my-1.5 border-t border-border" />

                <button
                  type="button"
                  onClick={() => {
                    resetDemoData();
                    setStatusMenuOpen(false);
                  }}
                  className="w-full flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer"
                >
                  <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                  <span>Reset Demo Data</span>
                </button>
              </>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );

  const quickCreateMenu = (
    <Menu.Root>
      <Tooltip content="Quick create" side="right">
        <Menu.Trigger
          aria-label="Quick create"
          className={`${
            navExpanded ? 'h-8 w-8' : 'h-9 w-9'
          } rounded-lg inline-flex items-center justify-center text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40`}
        >
          <PlusCircle className="h-[18px] w-[18px]" />
        </Menu.Trigger>
      </Tooltip>

      <Menu.Portal>
        <Menu.Positioner side="right" align="start" sideOffset={8} className="z-50">
          <Menu.Popup className="w-56 rounded-xl border border-border bg-popover text-popover-foreground shadow-lg p-1.5 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
            <Menu.Item
              onClick={() => {
                setActiveModule('tasks');
                setCreateIssueModalOpen(true);
              }}
              className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
            >
              <CheckSquare className="h-4 w-4 text-sky-700 dark:text-sky-400 shrink-0" />
              <span>New Issue</span>
            </Menu.Item>
            <Menu.Item
              onClick={() => {
                setActiveModule('calendar');
                setCreateEventModalOpen(true);
              }}
              className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
            >
              <Calendar className="h-4 w-4 text-primary shrink-0" />
              <span>New Event</span>
            </Menu.Item>
            {!isGuest && (
              <Menu.Item
                onClick={() => {
                  setActiveModule('meetings');
                  setCreateMeetingModalOpen(true);
                }}
                className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
              >
                <Video className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0" />
                <span>New Meeting</span>
              </Menu.Item>
            )}
            {!isGuest && (
              <Menu.Item
                onClick={() => {
                  setActiveModule('approvals');
                  setCreateApprovalModalOpen(true);
                }}
                className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
              >
                <CheckCircle2 className="h-4 w-4 text-amber-700 dark:text-amber-400 shrink-0" />
                <span>New Request</span>
              </Menu.Item>
            )}

            <Menu.Separator className="my-1.5 border-t border-border" />

            <Menu.Item
              onClick={() => createWorkspaceAsset('doc')}
              className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
            >
              <FileText className="h-4 w-4 text-sky-700 dark:text-sky-400 shrink-0" />
              <span>New Document</span>
            </Menu.Item>
            <Menu.Item
              onClick={() => createWorkspaceAsset('sheet')}
              className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
            >
              <FileSpreadsheet className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0" />
              <span>New Spreadsheet</span>
            </Menu.Item>
            <Menu.Item
              onClick={() => createWorkspaceAsset('slide')}
              className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
            >
              <Presentation className="h-4 w-4 text-amber-700 dark:text-amber-400 shrink-0" />
              <span>New Presentation</span>
            </Menu.Item>
            <Menu.Item
              onClick={() => createWorkspaceAsset('form')}
              className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
            >
              <ClipboardList className="h-4 w-4 text-rose-700 dark:text-rose-400 shrink-0" />
              <span>New Form</span>
            </Menu.Item>
            <Menu.Item
              onClick={() => openBaseTemplateModal()}
              className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
            >
              <Database className="h-4 w-4 text-foreground/75 shrink-0" />
              <span>New Base</span>
            </Menu.Item>

            <Menu.Separator className="my-1.5 border-t border-border" />

            {!isGuest && (
              <Menu.Item
                onClick={() => openCreateGroupModal([])}
                className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
              >
                <UsersRound className="h-4 w-4 text-primary shrink-0" />
                <span>New Group Chat</span>
              </Menu.Item>
            )}
            <Menu.Item
              onClick={() => openStartDmModal()}
              className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
            >
              <MessageSquarePlus className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span>New Direct Message</span>
            </Menu.Item>
            {canCreateAgent && (
              <Menu.Item
                onClick={() => setAgentDialogOpen(true)}
                className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
              >
                <Bot className="h-4 w-4 text-primary shrink-0" />
                <span>New Agent</span>
              </Menu.Item>
            )}
            <Menu.Item
              onClick={() => openComposeMail()}
              className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
            >
              <Mail className="h-4 w-4 text-sky-600 dark:text-sky-400 shrink-0" />
              <span>Compose Email</span>
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );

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
            {presenceMenu}
            <div className="flex items-center gap-1">
              {quickCreateMenu}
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
        </div>
      ) : (
        <div className="px-2 pt-3 pb-2 flex flex-col items-center gap-2 shrink-0">
          {presenceMenu}
          {quickCreateMenu}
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
        </div>
      )}

      {/* Middle Navigation List */}
      <nav
        aria-label="Primary navigation"
        className="flex-1 overflow-y-auto overflow-x-hidden px-2 py-1 space-y-0.5"
      >
        {PRIMARY_ITEMS.map(renderNavItem)}
        {canAccessAdmin && (
          <>
            <div className="my-1.5 mx-1 border-t border-sidebar-border/80" />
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
