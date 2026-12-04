import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import {
  ArrowRight,
  ArrowUp,
  Bell,
  BellOff,
  Bot,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Database,
  FileText,
  History,
  Inbox,
  Lock,
  MessageSquarePlus,
  Pencil,
  Plus,
  Sparkles,
  SquarePen,
  Trash2,
  X,
} from 'lucide-react';
import { chatNav } from '../chat/state/chatNav';
import { useAchilles } from '../../store/AchillesContext';
import type { CopilotScope, WorkspaceAssetType } from '../../types/achilles';
import { AgentAvatar } from '../../components/ui/AgentAvatar';
import { ASSET_META, AssetIcon } from '../../components/ui/AssetBadge';
import { Button, buttonVariants } from '../../components/ui/button';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { CopilotMessageList } from '../../components/overlays/CopilotMessageList';
import { cn } from '../../lib/cn';
import { getDynamicGreeting } from '../../lib/schedule';
import {
  canManageProject,
  canViewAgent,
  canViewAsset,
  canViewCopilotSession,
  canViewMeeting,
  canViewNotification,
  canViewProject,
  isApprovalPendingForUser,
} from '../../lib/permissions';
import {
  compareByDueDate,
  formatTaskDueDate,
  isTaskDueToday,
  isTaskOverdue,
} from '../../lib/taskDates';

type RailTab = 'inbox' | 'today' | 'files';
type InboxSubFilter = 'all' | 'mentions' | 'approvals';

const SCOPE_OPTIONS: { id: CopilotScope; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'files', label: 'Files' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'comms', label: 'Chat & Mail' },
];

const STARTER_PROMPTS: {
  label: string;
  scope: CopilotScope;
  icon: React.FC<{ className?: string }>;
}[] = [
  { label: 'Summarize my unread inbox', scope: 'comms', icon: Inbox },
  { label: 'Review pending approvals', scope: 'tasks', icon: CheckCircle2 },
  { label: 'Check my overdue tasks', scope: 'tasks', icon: Clock },
  { label: 'Draft a Q4 launch update', scope: 'files', icon: FileText },
];

const iconBtnClass =
  'size-8 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground inline-flex items-center justify-center transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer';

const hoverSparkleBtnClass =
  'size-7 rounded-md text-muted-foreground opacity-0 group-hover:opacity-100 focus-within:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-accent hover:text-primary inline-flex items-center justify-center transition-[opacity,transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer shrink-0';

export const HomeModule: React.FC = () => {
  const {
    currentUser,
    assets,
    spaces,
    teams,
    projects,
    activeProjectScope,
    setActiveProjectScope,
    openEditProjectDialog,
    openWorkspaceAsset,
    createWorkspaceAsset,
    openBaseTemplateModal,
    approvals,
    decideApproval,
    tasks,
    toggleTask,
    calendarEvents,
    meetings,
    getUserById,
    setActiveModule,
    homeInConversation: inConversation,
    setHomeInConversation: setInConversation,
    navigateToEntity,
    copilotSessions,
    activeCopilotSessionId,
    copilotScope,
    setCopilotScope,
    copilotFocusTick,
    selectCopilotSession,
    startNewCopilotSession,
    deleteCopilotSession,
    copilotMessages,
    sendCopilotPrompt,
    confirmCopilotAction,
    dismissCopilotAction,
    notifications,
    markNotificationRead,
    markAllNotificationsRead,
    dndEnabled,
    toggleDnd,
    agents,
    homeSelectedAgentId,
    setHomeSelectedAgentId,
    invokeAgentPrompt,
    openAgentsDirectory,
  } = useAchilles();

  const [promptInput, setPromptInput] = useState('');
  const [railTab, setRailTab] = useState<RailTab>('inbox');
  const [inboxFilter, setInboxFilter] = useState<InboxSubFilter>('all');

  const composerRef = useRef<HTMLTextAreaElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const overviewInboxRef = useRef<HTMLDivElement>(null);
  const overviewTodayRef = useRef<HTMLDivElement>(null);

  const scopedProject = useMemo(
    () =>
      activeProjectScope
        ? projects.find(
            (p) =>
              p.id === activeProjectScope &&
              p.status !== 'archived' &&
              canViewProject(currentUser, p, teams)
          ) ?? null
        : null,
    [projects, activeProjectScope, currentUser, teams]
  );

  const canManageScopedProject = useMemo(
    () => (scopedProject ? canManageProject(currentUser, scopedProject, teams) : false),
    [scopedProject, currentUser, teams]
  );

  const scopedCopilotSessions = useMemo(
    () =>
      copilotSessions.filter(
        (s) =>
          canViewCopilotSession(currentUser, s) &&
          (s.projectId ?? null) === (scopedProject?.id ?? null)
      ),
    [copilotSessions, currentUser, scopedProject]
  );

  const activeSession =
    scopedCopilotSessions.find((s) => s.id === activeCopilotSessionId) ??
    scopedCopilotSessions[0];

  const firstName = currentUser.name.split(' ')[0];

  useEffect(() => {
    if (copilotFocusTick > 0) {
      requestAnimationFrame(() => {
        composerRef.current?.focus();
      });
    }
  }, [copilotFocusTick]);

  useEffect(() => {
    if (inConversation && copilotMessages.length > 0) {
      const reducedMotion =
        typeof window !== 'undefined' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      messagesEndRef.current?.scrollIntoView({
        behavior: reducedMotion ? 'auto' : 'smooth',
        block: 'end',
      });
    }
  }, [inConversation, copilotMessages.length, activeCopilotSessionId]);

  // Auto-size composer textarea gently
  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const minH = inConversation ? 52 : 64;
    const maxH = inConversation ? 144 : 168;
    el.style.height = `${Math.min(Math.max(el.scrollHeight, minH), maxH)}px`;
  }, [promptInput, inConversation]);

  const pendingApprovals = useMemo(
    () => approvals.filter((a) => isApprovalPendingForUser(currentUser, a)),
    [approvals, currentUser]
  );

  const allOpenTasks = useMemo(
    () =>
      tasks
        .filter((t) => {
          if (
            t.completed ||
            t.issueType === 'epic' ||
            t.status === 'triage' ||
            t.status === 'declined' ||
            t.assigneeId !== currentUser.id
          ) {
            return false;
          }
          if (t.projectId) {
            const proj = projects.find((p) => p.id === t.projectId);
            if (!proj || proj.status === 'archived' || !canViewProject(currentUser, proj, teams)) {
              return false;
            }
          }
          return true;
        })
        .sort(compareByDueDate),
    [tasks, projects, currentUser, teams]
  );

  const openTasks = useMemo(
    () =>
      scopedProject
        ? allOpenTasks.filter((t) => t.projectId === scopedProject.id)
        : allOpenTasks,
    [allOpenTasks, scopedProject]
  );

  const hiddenTasksCount = scopedProject
    ? allOpenTasks.length - openTasks.length
    : 0;

  const overdueTaskCount = useMemo(
    () => openTasks.filter((t) => isTaskOverdue(t.dueDate, t.completed, t.status)).length,
    [openTasks]
  );

  const liveMeeting = useMemo(
    () =>
      meetings.find(
        (m) => m.status === 'live' && canViewMeeting(currentUser, m)
      ),
    [meetings, currentUser]
  );

  const todayEvents = useMemo(
    () =>
      calendarEvents
        .filter((e) => e.attendeeIds.includes(currentUser.id))
        .slice(0, 4),
    [calendarEvents, currentUser.id]
  );

  const allAccessibleAssets = useMemo(
    () => assets.filter((a) => canViewAsset(currentUser, a, spaces, teams)),
    [assets, currentUser, spaces, teams]
  );

  const scopedAccessibleAssets = useMemo(
    () =>
      scopedProject
        ? allAccessibleAssets.filter((a) => a.projectIds?.includes(scopedProject.id))
        : allAccessibleAssets,
    [allAccessibleAssets, scopedProject]
  );

  const recentAccessibleAssets = useMemo(
    () => scopedAccessibleAssets.slice(0, 6),
    [scopedAccessibleAssets]
  );

  const hiddenAssetsCount = scopedProject
    ? allAccessibleAssets.length - scopedAccessibleAssets.length
    : 0;

  const userNotifications = useMemo(
    () => notifications.filter((n) => canViewNotification(currentUser, n)),
    [notifications, currentUser]
  );

  const visibleNotifications = useMemo(() => {
    if (inboxFilter === 'approvals') return [];
    if (inboxFilter === 'mentions') {
      return userNotifications.filter((n) => n.kind === 'mention' || n.kind === 'comment');
    }
    return userNotifications;
  }, [userNotifications, inboxFilter]);

  const unreadCount = useMemo(
    () => userNotifications.filter((n) => n.unread).length,
    [userNotifications]
  );

  const inboxBadgeCount = unreadCount + pendingApprovals.length;

  const activeScopeOption =
    SCOPE_OPTIONS.find((opt) => opt.id === copilotScope) ?? SCOPE_OPTIONS[0];

  const viewablePublishedAgents = useMemo(
    () =>
      agents.filter(
        (a) =>
          a.status === 'published' &&
          canViewAgent(currentUser, a, teams, projects)
      ),
    [agents, currentUser, teams, projects]
  );

  const selectedHomeAgent = useMemo(
    () =>
      homeSelectedAgentId
        ? viewablePublishedAgents.find((a) => a.id === homeSelectedAgentId) ?? null
        : null,
    [homeSelectedAgentId, viewablePublishedAgents]
  );

  const handleSendPrompt = (text?: string, scopeOverride?: CopilotScope) => {
    const query = (text ?? promptInput).trim();
    if (!query) return;
    if (selectedHomeAgent) {
      invokeAgentPrompt({
        agentId: selectedHomeAgent.id,
        prompt: query,
        surface: 'home',
      });
    } else {
      sendCopilotPrompt(query, scopeOverride ?? copilotScope);
    }
    if (!text) {
      setPromptInput('');
    }
    setInConversation(true);
    requestAnimationFrame(() => {
      composerRef.current?.focus();
    });
  };

  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSendPrompt();
    }
  };

  const handleHandoffToCopilot = (prompt: string, scope: CopilotScope = 'all') => {
    setCopilotScope(scope);
    sendCopilotPrompt(prompt, scope);
    setInConversation(true);
    requestAnimationFrame(() => {
      composerRef.current?.focus();
    });
  };

  const handleNewChat = () => {
    startNewCopilotSession();
    setInConversation(false);
    requestAnimationFrame(() => {
      composerRef.current?.focus();
    });
  };

  const renderHistoryMenu = (align: 'start' | 'end', compactCardTrigger = false) => (
    <Menu.Root>
      <Menu.Trigger
        aria-label="Conversation history"
        className={cn(
          compactCardTrigger
            ? 'h-8 px-2.5 rounded-lg border border-border bg-card text-xs font-medium text-foreground hover:bg-accent inline-flex items-center gap-1.5 transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer'
            : cn(
                buttonVariants({ variant: 'ghost', size: 'sm' }),
                'text-muted-foreground gap-1.5'
              )
        )}
      >
        <History className="h-3.5 w-3.5 text-muted-foreground" />
        <span>History</span>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={6} align={align} className="z-50">
          <Menu.Popup className="w-72 rounded-xl border border-border bg-popover text-popover-foreground shadow-xl p-1.5 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
            <Menu.Item
              onClick={handleNewChat}
              className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-sm font-medium text-primary cursor-pointer outline-none data-[highlighted]:bg-accent"
            >
              <Plus className="h-4 w-4" />
              <span>New chat</span>
            </Menu.Item>

            <div className="my-1 border-t border-border" />

            <div className="max-h-64 overflow-y-auto space-y-0.5">
              {scopedCopilotSessions.length === 0 ? (
                <p className="px-2.5 py-2 text-xs text-muted-foreground">
                  {scopedProject ? `No chats in ${scopedProject.name} yet.` : 'No chats yet.'}
                </p>
              ) : (
                scopedCopilotSessions.map((session) => {
                  const isActive = session.id === activeSession?.id;
                  return (
                    <div
                      key={session.id}
                      className={cn(
                        'group flex items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 transition-colors',
                        isActive ? 'bg-accent/80' : 'hover:bg-accent/60'
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          selectCopilotSession(session.id);
                          if (session.messages.length > 0) {
                            setInConversation(true);
                          } else {
                            setInConversation(false);
                            requestAnimationFrame(() => composerRef.current?.focus());
                          }
                        }}
                        className="flex-1 min-w-0 text-left flex items-center gap-2 cursor-pointer"
                      >
                        <span
                          className={cn(
                            'h-1.5 w-1.5 rounded-full shrink-0',
                            isActive ? 'bg-primary' : 'bg-transparent'
                          )}
                        />
                        <div className="min-w-0 flex-1">
                          <p
                            className={cn(
                              'text-sm truncate',
                              isActive
                                ? 'font-semibold text-foreground'
                                : 'font-medium text-foreground'
                            )}
                          >
                            {session.title}
                          </p>
                          <p className="text-xs text-muted-foreground tabular-nums">
                            {session.updatedAt}
                          </p>
                        </div>
                      </button>
                      <Tooltip content="Delete chat" side="right">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (session.id === activeSession?.id) {
                              const remaining = scopedCopilotSessions.filter(
                                (s) => s.id !== session.id
                              );
                              const nextSession = remaining[0];
                              if (!nextSession || nextSession.messages.length === 0) {
                                setInConversation(false);
                              }
                            }
                            deleteCopilotSession(session.id);
                          }}
                          aria-label={`Delete ${session.title}`}
                          className="p-1.5 rounded-md text-muted-foreground opacity-0 group-hover:opacity-100 focus-within:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-background hover:text-destructive transition-[opacity,color,background-color] duration-150 cursor-pointer shrink-0"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </Tooltip>
                    </div>
                  );
                })
              )}
            </div>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );

  const renderDndButton = (showLabel = false) => (
    <Tooltip
      content={dndEnabled ? 'Disable Do Not Disturb' : 'Enable Do Not Disturb'}
      side="bottom"
    >
      <button
        type="button"
        onClick={toggleDnd}
        aria-label={dndEnabled ? 'Disable Do Not Disturb' : 'Enable Do Not Disturb'}
        className={cn(
          'h-8 rounded-lg border inline-flex items-center justify-center gap-1.5 text-xs font-medium transition-[transform,background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer',
          showLabel ? 'px-2.5' : 'w-8',
          dndEnabled
            ? 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300'
            : 'border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground'
        )}
      >
        {dndEnabled ? <BellOff className="h-3.5 w-3.5" /> : <Bell className="h-3.5 w-3.5" />}
        {showLabel && <span>DND</span>}
      </button>
    </Tooltip>
  );

  const renderNewMenu = () => (
    <Menu.Root>
      <Menu.Trigger
        className={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'h-8 px-2.5 text-xs')}
      >
        <Plus className="h-3.5 w-3.5" />
        <span>New</span>
        <ChevronDown className="h-3 w-3 opacity-80" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={6} align="end" className="z-50">
          <Menu.Popup className="w-52 rounded-xl border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
            {(
              [
                { type: 'doc', label: 'New Document' },
                { type: 'sheet', label: 'New Spreadsheet' },
                { type: 'slide', label: 'New Presentation' },
                { type: 'form', label: 'New Form' },
              ] as { type: Exclude<WorkspaceAssetType, 'base'>; label: string }[]
            ).map(({ type, label }) => {
              const meta = ASSET_META[type];
              return (
                <Menu.Item
                  key={type}
                  onClick={() => createWorkspaceAsset(type)}
                  className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                >
                  <meta.Icon className={`h-4 w-4 ${meta.colorClass}`} />
                  <span>{label}</span>
                </Menu.Item>
              );
            })}
            <Menu.Item
              onClick={() => openBaseTemplateModal()}
              className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
            >
              <Database className="h-4 w-4 text-foreground/75" />
              <span>New Base</span>
            </Menu.Item>
            {currentUser.orgRole !== 'guest' && (
              <>
                <div className="my-1 border-t border-border" />
                <Menu.Item
                  onClick={() => { setActiveModule('chat'); chatNav.openGroupDialog([]); }}
                  className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                >
                  <MessageSquarePlus className="h-4 w-4 text-primary" />
                  <span>New Group Chat</span>
                </Menu.Item>
              </>
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );

  const renderScopeMenu = (side: 'top' | 'bottom') => (
    <Menu.Root>
      <Menu.Trigger className="h-7 rounded-lg border border-border bg-muted/45 hover:bg-accent px-2.5 text-xs font-medium text-foreground inline-flex items-center gap-1.5 transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer">
        <span>{activeScopeOption.label}</span>
        <ChevronDown className="h-3 w-3 text-muted-foreground" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side={side} sideOffset={6} align="start" className="z-50">
          <Menu.Popup className="w-44 rounded-xl border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
            {SCOPE_OPTIONS.map((opt) => {
              const selected = opt.id === copilotScope;
              return (
                <Menu.Item
                  key={opt.id}
                  onClick={() => setCopilotScope(opt.id)}
                  className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                >
                  <span>{opt.label}</span>
                  {selected && <Check className="h-3.5 w-3.5 text-primary" />}
                </Menu.Item>
              );
            })}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );

  const renderAgentSelectorMenu = (side: 'top' | 'bottom') => (
    <Menu.Root>
      <Menu.Trigger
        className={cn(
          'h-7 rounded-lg border px-2 text-xs font-medium inline-flex items-center gap-1.5 transition-[transform,background-color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer',
          selectedHomeAgent
            ? 'border-primary/40 bg-primary/10 text-primary'
            : 'border-border bg-muted/45 hover:bg-accent text-foreground'
        )}
      >
        {selectedHomeAgent ? (
          <AgentAvatar
            icon={selectedHomeAgent.icon}
            tone={selectedHomeAgent.accentTone}
            size="xs"
            className="h-4 w-4"
          />
        ) : (
          <Bot className="h-3.5 w-3.5 text-muted-foreground" />
        )}
        <span className="truncate max-w-[140px]">
          {selectedHomeAgent ? selectedHomeAgent.name : 'Achilles Copilot'}
        </span>
        <ChevronDown className="h-3 w-3 opacity-75 shrink-0" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side={side} sideOffset={6} align="start" className="z-50">
          <Menu.Popup className="w-72 rounded-xl border border-border bg-popover text-popover-foreground shadow-lg p-1.5 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
            <Menu.Item
              onClick={() => setHomeSelectedAgentId(null)}
              className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-xs font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className="h-5 w-5 rounded-md bg-primary/10 text-primary inline-flex items-center justify-center shrink-0">
                  <Sparkles className="h-3 w-3" />
                </span>
                <div className="min-w-0">
                  <div className="font-semibold truncate">Achilles Copilot</div>
                  <div className="text-[10px] text-muted-foreground truncate">
                    General workspace assistant
                  </div>
                </div>
              </div>
              {!selectedHomeAgent && <Check className="h-3.5 w-3.5 text-primary shrink-0" />}
            </Menu.Item>

            {viewablePublishedAgents.length > 0 && (
              <>
                <div className="my-1 border-t border-border" />
                <p className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Specialized Agents
                </p>
                <div className="max-h-56 overflow-y-auto space-y-0.5">
                  {viewablePublishedAgents.map((ag) => {
                    const selected = selectedHomeAgent?.id === ag.id;
                    return (
                      <Menu.Item
                        key={ag.id}
                        onClick={() => setHomeSelectedAgentId(ag.id)}
                        className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <AgentAvatar icon={ag.icon} tone={ag.accentTone} size="xs" />
                          <div className="min-w-0">
                            <div className="font-medium truncate">{ag.name}</div>
                            <div className="text-[10px] font-mono text-muted-foreground truncate">
                              @{ag.handle} · {ag.visibility}
                            </div>
                          </div>
                        </div>
                        {selected && <Check className="h-3.5 w-3.5 text-primary shrink-0" />}
                      </Menu.Item>
                    );
                  })}
                </div>
              </>
            )}

            <div className="my-1 border-t border-border" />
            <Menu.Item
              onClick={() => openAgentsDirectory('directory')}
              className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium text-primary cursor-pointer outline-none data-[highlighted]:bg-accent"
            >
              <span>Browse Agents Directory</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );

  const renderSummaryLine = (centered = false) => (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground tabular-nums',
        centered && 'justify-center mt-1.5'
      )}
    >
      {overdueTaskCount > 0 && (
        <button
          type="button"
          onClick={() => {
            if (inConversation) {
              setRailTab('today');
            } else {
              const reducedMotion =
                typeof window !== 'undefined' &&
                window.matchMedia('(prefers-reduced-motion: reduce)').matches;
              overviewTodayRef.current?.scrollIntoView({
                behavior: reducedMotion ? 'auto' : 'smooth',
                block: 'nearest',
              });
            }
          }}
          className="hover:text-foreground transition-colors cursor-pointer"
        >
          {overdueTaskCount} overdue {overdueTaskCount === 1 ? 'task' : 'tasks'}
        </button>
      )}

      {overdueTaskCount > 0 && pendingApprovals.length > 0 && (
        <span aria-hidden="true" className="text-muted-foreground/40">
          ·
        </span>
      )}

      {pendingApprovals.length > 0 && (
        <button
          type="button"
          onClick={() => {
            setInboxFilter('approvals');
            if (inConversation) {
              setRailTab('inbox');
            } else {
              const reducedMotion =
                typeof window !== 'undefined' &&
                window.matchMedia('(prefers-reduced-motion: reduce)').matches;
              overviewInboxRef.current?.scrollIntoView({
                behavior: reducedMotion ? 'auto' : 'smooth',
                block: 'nearest',
              });
            }
          }}
          className="hover:text-foreground transition-colors cursor-pointer"
        >
          {pendingApprovals.length} {pendingApprovals.length === 1 ? 'approval' : 'approvals'}{' '}
          waiting
        </button>
      )}

      {(overdueTaskCount > 0 || pendingApprovals.length > 0) && liveMeeting && (
        <span aria-hidden="true" className="text-muted-foreground/40">
          ·
        </span>
      )}

      {liveMeeting && (
        <button
          type="button"
          onClick={() => navigateToEntity('meetings', liveMeeting.id)}
          className="inline-flex items-center gap-1.5 hover:text-foreground transition-colors cursor-pointer"
        >
          <span className="h-1.5 w-1.5 rounded-full bg-rose-500 shrink-0" />
          <span>1 live meeting</span>
        </button>
      )}

      {overdueTaskCount === 0 && pendingApprovals.length === 0 && !liveMeeting && (
        <span>You’re all caught up for today.</span>
      )}
    </div>
  );

  // ===========================================================================
  // STATE 1: HOME OVERVIEW (Unified Lakehouse-Style Canvas)
  // ===========================================================================
  if (!inConversation) {
    return (
      <div className="h-full overflow-y-auto bg-muted/20">
        {/* 1. Top Utility Strip */}
        <div className="max-w-5xl mx-auto px-6 pt-5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            {renderHistoryMenu('start', true)}

            {copilotMessages.length > 0 && (
              <button
                type="button"
                onClick={() => setInConversation(true)}
                className="h-8 px-3 rounded-full border border-border bg-card text-xs font-medium text-foreground hover:bg-accent hover:border-primary/35 inline-flex items-center gap-1.5 transition-[transform,background-color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer truncate"
              >
                <span>Resume chat</span>
                <ArrowRight className="h-3 w-3 text-muted-foreground shrink-0" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {renderDndButton(true)}
            {renderNewMenu()}
          </div>
        </div>

        {/* 2. Centered Agentic Hero */}
        <section className="max-w-2xl mx-auto px-6 pt-4 pb-7 text-center">
          <h1 className="text-2xl font-semibold tracking-[-0.02em] text-foreground">
            {getDynamicGreeting()}, {firstName}
          </h1>

          {renderSummaryLine(true)}

          {scopedProject && (
            <div className="mt-3 flex justify-center">
              <div className="inline-flex flex-wrap items-center justify-center gap-x-2 gap-y-1 rounded-full border border-border bg-card px-3 py-1 text-xs text-muted-foreground shadow-2xs">
                <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                  <span
                    className="h-2 w-2 rounded-full shrink-0"
                    style={{ backgroundColor: scopedProject.color }}
                  />
                  <span>{scopedProject.name}</span>
                  {scopedProject.visibility === 'private' && (
                    <Lock className="h-3 w-3 text-muted-foreground shrink-0" />
                  )}
                </span>
                <span aria-hidden="true" className="text-muted-foreground/40">
                  ·
                </span>
                <span className="tabular-nums">
                  {scopedAccessibleAssets.length}{' '}
                  {scopedAccessibleAssets.length === 1 ? 'file' : 'files'}
                </span>
                <span aria-hidden="true" className="text-muted-foreground/40">
                  ·
                </span>
                <span className="tabular-nums">
                  {openTasks.length} open {openTasks.length === 1 ? 'task' : 'tasks'}
                </span>
                {canManageScopedProject && (
                  <>
                    <span aria-hidden="true" className="text-muted-foreground/40">
                      ·
                    </span>
                    <Tooltip
                      content={scopedProject.description || 'Edit project details'}
                      side="bottom"
                    >
                      <button
                        type="button"
                        onClick={() => openEditProjectDialog(scopedProject.id)}
                        className="inline-flex items-center gap-1 font-medium text-foreground/85 hover:text-primary transition-colors cursor-pointer"
                      >
                        <span>Edit</span>
                        <Pencil className="h-3 w-3" />
                      </button>
                    </Tooltip>
                  </>
                )}
                <Tooltip content="Show all projects" side="bottom">
                  <button
                    type="button"
                    onClick={() => setActiveProjectScope(null)}
                    aria-label="Clear project scope"
                    className="ml-0.5 size-4 rounded-full inline-flex items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] cursor-pointer"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </Tooltip>
              </div>
            </div>
          )}

          {/* Prominent Multi-Line Composer Card */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleSendPrompt();
            }}
            className="mt-5 rounded-2xl border border-border bg-card shadow-sm text-left focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-primary/10 transition-[border-color,box-shadow] duration-150"
          >
            {selectedHomeAgent && (
              <div className="px-4 pt-3 pb-0.5 flex items-center justify-between gap-2">
                <span
                  title={selectedHomeAgent.name}
                  className="inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-primary/8 px-2.5 py-0.5 text-xs font-medium text-primary"
                >
                  <AgentAvatar
                    icon={selectedHomeAgent.icon}
                    tone={selectedHomeAgent.accentTone}
                    size="xs"
                    className="h-4 w-4"
                  />
                  <span className="font-mono">@{selectedHomeAgent.handle}</span>
                  <button
                    type="button"
                    aria-label="Clear selected agent"
                    onClick={() => setHomeSelectedAgentId(null)}
                    className="ml-0.5 rounded-full p-0.5 hover:bg-primary/15 cursor-pointer"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
                <span className="text-[11px] text-muted-foreground">
                  {selectedHomeAgent.autonomyMode === 'hitl-confirm' ? 'HITL Confirm' : 'Read-Only'}
                </span>
              </div>
            )}

            <textarea
              ref={composerRef}
              rows={2}
              value={promptInput}
              onChange={(e) => setPromptInput(e.target.value)}
              onKeyDown={handleComposerKeyDown}
              placeholder={
                selectedHomeAgent
                  ? `Message @${selectedHomeAgent.handle} (${selectedHomeAgent.name})...`
                  : 'Ask Copilot anything, or tell it what to do...'
              }
              className="w-full resize-none bg-transparent px-4 pt-3.5 pb-1.5 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none"
            />

            <div className="px-3 pb-2.5 pt-1 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 flex-wrap">
                {renderAgentSelectorMenu('bottom')}
                {!selectedHomeAgent && renderScopeMenu('bottom')}

                <Tooltip content="Only searches files and spaces you have access to" side="top">
                  <span
                    role="img"
                    aria-label="Workspace access scope"
                    className="size-7 rounded-md text-muted-foreground/80 inline-flex items-center justify-center"
                  >
                    <Lock className="h-3.5 w-3.5" />
                  </span>
                </Tooltip>
              </div>

              <Tooltip content="Send" shortcut="↵" side="top">
                <button
                  type="submit"
                  disabled={!promptInput.trim()}
                  aria-label="Send message"
                  className="size-8 rounded-lg bg-primary text-primary-foreground inline-flex items-center justify-center transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] disabled:opacity-40 disabled:pointer-events-none cursor-pointer shrink-0"
                >
                  <ArrowUp className="h-4 w-4" />
                </button>
              </Tooltip>
            </div>
          </form>

          {/* Compact Starter Pills (Copilot or Selected Agent) */}
          <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
            {selectedHomeAgent
              ? selectedHomeAgent.starterPrompts.slice(0, 3).map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() => handleSendPrompt(prompt)}
                    className="h-8 px-3 rounded-full border border-primary/30 bg-primary/5 text-xs font-medium text-foreground hover:bg-primary/10 hover:border-primary/50 transition-[transform,background-color,color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Bot className="h-3.5 w-3.5 text-primary shrink-0" />
                    <span>{prompt}</span>
                  </button>
                ))
              : STARTER_PROMPTS.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.label}
                      type="button"
                      onClick={() => {
                        setCopilotScope(item.scope);
                        handleSendPrompt(item.label, item.scope);
                      }}
                      className="h-8 px-3 rounded-full border border-border bg-card/80 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-card hover:border-border/80 transition-[transform,background-color,color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Icon className="h-3.5 w-3.5 shrink-0" />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
          </div>
        </section>

        {/* 3. Live Manual Workspace Immediately Below Hero */}
        <section className="max-w-5xl mx-auto px-6 pb-20 space-y-5">
          {/* Compact 1-Row Live Meeting Strip */}
          {liveMeeting && (
            <div className="rounded-xl border border-border bg-card px-4 py-2.5 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="h-2 w-2 rounded-full bg-rose-500 shrink-0" aria-label="Live now" />
                <span className="text-sm font-medium text-foreground truncate">
                  {liveMeeting.title}
                </span>
                <span aria-hidden="true" className="text-muted-foreground/40 text-xs">
                  ·
                </span>
                <span className="text-xs text-muted-foreground font-mono tabular-nums shrink-0">
                  {liveMeeting.timeLabel}
                </span>
              </div>
              <Button
                variant="default"
                size="sm"
                onClick={() => navigateToEntity('meetings', liveMeeting.id)}
                className="h-7 px-3 text-xs shrink-0"
              >
                Join
              </Button>
            </div>
          )}

          {/* Balanced 2-Column Manual Grid */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* Left (lg:col-span-7): Inbox */}
            <div ref={overviewInboxRef} className="lg:col-span-7 space-y-2.5 min-w-0">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <h2 className="text-sm font-semibold text-foreground shrink-0">Inbox</h2>
                  <SegmentedControl<InboxSubFilter>
                    size="sm"
                    value={inboxFilter}
                    onValueChange={setInboxFilter}
                    ariaLabel="Filter inbox"
                    options={[
                      { value: 'all', label: 'All' },
                      { value: 'mentions', label: 'Mentions' },
                      {
                        value: 'approvals',
                        label: 'Approvals',
                        count: pendingApprovals.length > 0 ? pendingApprovals.length : undefined,
                      },
                    ]}
                  />
                </div>

                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={markAllNotificationsRead}
                    className="text-xs font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer shrink-0"
                  >
                    Mark all read
                  </button>
                )}
              </div>

              <div className="rounded-xl border border-border bg-card divide-y divide-border overflow-hidden">
                {/* Inline Pending Approvals */}
                {(inboxFilter === 'all' || inboxFilter === 'approvals') &&
                  pendingApprovals.map((apr) => {
                    const reqUser = getUserById(apr.requesterId);
                    return (
                      <div
                        key={apr.id}
                        className="group px-4 py-3 flex flex-wrap sm:flex-nowrap items-center justify-between gap-3 hover:bg-muted/30 transition-colors"
                      >
                        <div className="flex items-center gap-2.5 min-w-0 flex-1">
                          <UserAvatar user={reqUser} size="sm" />
                          <div className="min-w-0 flex-1">
                            <button
                              type="button"
                              onClick={() => navigateToEntity('approvals', apr.id)}
                              className="text-left text-sm font-medium text-foreground hover:text-primary transition-colors truncate block max-w-full cursor-pointer"
                            >
                              {apr.title}
                            </button>
                            <p className="text-xs text-muted-foreground tabular-nums truncate mt-0.5">
                              {reqUser.name}
                              {apr.amount ? ` · ${apr.amount}` : ` · ${apr.category}`}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <Tooltip content="Ask Copilot to review" side="top">
                            <button
                              type="button"
                              aria-label={`Ask Copilot to review ${apr.title}`}
                              onClick={() =>
                                handleHandoffToCopilot(
                                  `Review approval request: ${apr.title}`,
                                  'tasks'
                                )
                              }
                              className={hoverSparkleBtnClass}
                            >
                              <Sparkles className="h-3.5 w-3.5" />
                            </button>
                          </Tooltip>

                          <Button
                            variant="default"
                            size="sm"
                            onClick={() => decideApproval(apr.id, 'approved')}
                            className="h-7 px-2.5 text-xs"
                          >
                            <Check className="h-3 w-3" />
                            <span>Approve</span>
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => decideApproval(apr.id, 'rejected')}
                            className="h-7 px-2.5 text-xs hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive"
                          >
                            <X className="h-3 w-3" />
                            <span>Reject</span>
                          </Button>
                        </div>
                      </div>
                    );
                  })}

                {/* Notifications & Mentions */}
                {visibleNotifications.map((notif) => {
                  const actor = getUserById(notif.actorId);
                  return (
                    <div
                      key={notif.id}
                      className="group px-4 py-3 flex items-start justify-between gap-2.5 hover:bg-muted/30 transition-colors"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          markNotificationRead(notif.id);
                          navigateToEntity(notif.targetModule, notif.targetEntityId);
                        }}
                        className="flex-1 min-w-0 flex items-start gap-2.5 text-left cursor-pointer"
                      >
                        <div className="relative shrink-0 mt-0.5">
                          <UserAvatar user={actor} size="sm" />
                          {notif.unread && (
                            <span
                              className="absolute -left-1.5 top-1/2 -translate-y-1/2 h-1.5 w-1.5 rounded-full bg-primary"
                              aria-label="Unread"
                            />
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <p
                            className={cn(
                              'text-sm truncate',
                              notif.unread
                                ? 'font-semibold text-foreground'
                                : 'font-medium text-foreground/85'
                            )}
                          >
                            {notif.title}
                          </p>
                          <p className="text-xs text-muted-foreground truncate mt-0.5">
                            {notif.preview}
                          </p>
                        </div>
                      </button>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <Tooltip content="Ask Copilot about this" side="left">
                          <button
                            type="button"
                            aria-label={`Ask Copilot about ${notif.title}`}
                            onClick={() => {
                              markNotificationRead(notif.id);
                              handleHandoffToCopilot(
                                `Summarize and suggest next steps for: ${notif.title} (${notif.preview})`,
                                'comms'
                              );
                            }}
                            className={hoverSparkleBtnClass}
                          >
                            <Sparkles className="h-3.5 w-3.5" />
                          </button>
                        </Tooltip>
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {notif.timestamp}
                        </span>
                      </div>
                    </div>
                  );
                })}

                {inboxFilter === 'approvals' && pendingApprovals.length === 0 && (
                  <div className="px-4 py-8 text-center text-sm text-muted-foreground">
                    You’re all caught up on approvals.
                  </div>
                )}

                {inboxFilter === 'mentions' && visibleNotifications.length === 0 && (
                  <div className="px-4 py-8 text-center text-sm text-muted-foreground">
                    No recent mentions or comments.
                  </div>
                )}

                {inboxFilter === 'all' &&
                  pendingApprovals.length === 0 &&
                  visibleNotifications.length === 0 && (
                    <div className="px-4 py-8 text-center text-sm text-muted-foreground">
                      Your inbox is clear.
                    </div>
                  )}
              </div>
            </div>

            {/* Right (lg:col-span-5): Today & Recent Files */}
            <div ref={overviewTodayRef} className="lg:col-span-5 space-y-5 min-w-0">
              {/* Today Card */}
              <div className="rounded-xl border border-border bg-card overflow-hidden">
                <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-foreground">Today</h2>
                  <button
                    type="button"
                    onClick={() => setActiveModule('tasks')}
                    className="text-xs font-medium text-muted-foreground hover:text-foreground transition-colors inline-flex items-center gap-1 cursor-pointer"
                  >
                    <span>All tasks</span>
                    <ArrowRight className="h-3 w-3" />
                  </button>
                </div>

                {/* Open Tasks (up to 4) */}
                <div className="divide-y divide-border">
                  {openTasks.length === 0 ? (
                    <div className="px-4 py-4 text-sm text-muted-foreground flex items-center justify-between gap-2">
                      <span>
                        {scopedProject
                          ? `No open tasks in ${scopedProject.name}.`
                          : 'All tasks completed.'}
                      </span>
                      {scopedProject && hiddenTasksCount > 0 && (
                        <button
                          type="button"
                          onClick={() => setActiveProjectScope(null)}
                          className="text-xs font-medium text-primary hover:underline cursor-pointer shrink-0"
                        >
                          Show all projects
                        </button>
                      )}
                    </div>
                  ) : (
                    openTasks.slice(0, 4).map((t) => {
                      const overdue = isTaskOverdue(t.dueDate, t.completed, t.status);
                      const dueToday = isTaskDueToday(t.dueDate, t.completed, t.status);
                      const dueLabel = formatTaskDueDate(t.dueDate, {
                        completed: t.completed,
                        status: t.status,
                        includeOverduePrefix: true,
                      });
                      return (
                        <div
                          key={t.id}
                          className="group px-4 py-2.5 flex items-center justify-between gap-2 hover:bg-muted/30 transition-colors"
                        >
                          <div className="flex items-center gap-2.5 min-w-0 flex-1">
                            <input
                              type="checkbox"
                              checked={t.completed}
                              onChange={() => toggleTask(t.id)}
                              aria-label={`Complete ${t.title}`}
                              className="h-4 w-4 rounded border-input accent-primary cursor-pointer shrink-0"
                            />
                            <button
                              type="button"
                              onClick={() => navigateToEntity('tasks', t.id)}
                              className="text-left text-sm font-medium text-foreground hover:text-primary transition-colors truncate cursor-pointer min-w-0"
                            >
                              {t.title}
                            </button>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <Tooltip content="Ask Copilot about this task" side="left">
                              <button
                                type="button"
                                aria-label={`Ask Copilot about ${t.title}`}
                                onClick={() =>
                                  handleHandoffToCopilot(
                                    `Help me check status and next steps for task: ${t.title}`,
                                    'tasks'
                                  )
                                }
                                className={hoverSparkleBtnClass}
                              >
                                <Sparkles className="h-3.5 w-3.5" />
                              </button>
                            </Tooltip>

                            {t.dueDate && (
                              <span
                                className={cn(
                                  'shrink-0 text-[11px] font-medium tabular-nums rounded px-1.5 py-0.5',
                                  overdue
                                    ? 'bg-red-500/12 text-red-600 dark:text-red-400'
                                    : dueToday
                                      ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                      : 'text-muted-foreground'
                                )}
                              >
                                {dueLabel}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                  {scopedProject && openTasks.length > 0 && hiddenTasksCount > 0 && (
                    <div className="px-4 py-2 bg-muted/20 text-xs text-muted-foreground flex items-center justify-between gap-2 tabular-nums">
                      <span>
                        {hiddenTasksCount} more {hiddenTasksCount === 1 ? 'task' : 'tasks'} in other projects
                      </span>
                      <button
                        type="button"
                        onClick={() => setActiveProjectScope(null)}
                        className="font-medium text-primary hover:underline cursor-pointer shrink-0"
                      >
                        View all
                      </button>
                    </div>
                  )}
                </div>

                {/* Divider + Today's Schedule */}
                <div className="border-t border-border">
                  <div className="px-4 py-2 bg-muted/25 border-b border-border flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">Schedule</span>
                    <button
                      type="button"
                      onClick={() => setActiveModule('calendar')}
                      className="text-xs font-medium text-muted-foreground hover:text-foreground transition-colors inline-flex items-center gap-1 cursor-pointer"
                    >
                      <span>Calendar</span>
                      <ArrowRight className="h-3 w-3" />
                    </button>
                  </div>

                  <div className="divide-y divide-border">
                    {todayEvents.length === 0 ? (
                      <div className="px-4 py-5 text-center text-sm text-muted-foreground">
                        No meetings scheduled for today.
                      </div>
                    ) : (
                      todayEvents.slice(0, 3).map((ev) => {
                        const wholeHour = Math.floor(ev.startHour);
                        const mins = Math.round((ev.startHour - wholeHour) * 60);
                        const timeStr = `${String(wholeHour).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
                        return (
                          <div
                            key={ev.id}
                            className="px-4 py-2.5 flex items-center justify-between gap-2.5 hover:bg-muted/30 transition-colors"
                          >
                            <button
                              type="button"
                              onClick={() =>
                                ev.meetingId
                                  ? navigateToEntity('meetings', ev.meetingId)
                                  : setActiveModule('calendar')
                              }
                              className="flex-1 min-w-0 flex items-baseline gap-2.5 text-left cursor-pointer"
                            >
                              <span className="font-mono text-xs text-muted-foreground tabular-nums shrink-0">
                                {timeStr}
                              </span>
                              <div className="min-w-0">
                                <p className="text-sm font-medium text-foreground truncate">
                                  {ev.title}
                                </p>
                                {ev.location && (
                                  <p className="text-xs text-muted-foreground truncate">
                                    {ev.location}
                                  </p>
                                )}
                              </div>
                            </button>

                            {ev.meetingId ? (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => navigateToEntity('meetings', ev.meetingId)}
                                className="h-7 px-2.5 text-xs shrink-0"
                              >
                                Join
                              </Button>
                            ) : (
                              <Calendar className="h-3.5 w-3.5 text-muted-foreground/60 shrink-0" />
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>

              {/* Recent Files Card */}
              <div className="rounded-xl border border-border bg-card overflow-hidden">
                <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-foreground">Recent Files</h2>
                  <button
                    type="button"
                    onClick={() => setActiveModule('workspace')}
                    className="text-xs font-medium text-muted-foreground hover:text-foreground transition-colors inline-flex items-center gap-1 cursor-pointer"
                  >
                    <span>All files</span>
                    <ArrowRight className="h-3 w-3" />
                  </button>
                </div>

                <div className="divide-y divide-border">
                  {recentAccessibleAssets.length === 0 ? (
                    <div className="px-4 py-6 text-center text-sm text-muted-foreground space-y-2">
                      <p>
                        {scopedProject
                          ? `No files linked to ${scopedProject.name} yet.`
                          : 'No accessible files yet.'}
                      </p>
                      {scopedProject && hiddenAssetsCount > 0 && (
                        <button
                          type="button"
                          onClick={() => setActiveProjectScope(null)}
                          className="text-xs font-medium text-primary hover:underline cursor-pointer"
                        >
                          Show all projects
                        </button>
                      )}
                    </div>
                  ) : (
                    recentAccessibleAssets.slice(0, 4).map((asset) => {
                      const space = asset.spaceId
                        ? spaces.find((s) => s.id === asset.spaceId)
                        : undefined;
                      return (
                        <div
                          key={asset.id}
                          className="group px-4 py-2.5 hover:bg-muted/30 flex items-center justify-between gap-2 transition-colors"
                        >
                          <button
                            type="button"
                            onClick={() => openWorkspaceAsset(asset.id)}
                            className="flex-1 min-w-0 flex items-center gap-2.5 text-left cursor-pointer"
                          >
                            <AssetIcon type={asset.type} size="sm" />
                            <div className="min-w-0 flex-1">
                              <p className="text-sm font-medium text-foreground truncate">
                                {asset.title}
                              </p>
                              <div className="flex items-center gap-1.5 mt-0.5">
                                {space && (
                                  <span className="inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground truncate max-w-[140px]">
                                    {space.name}
                                  </span>
                                )}
                                <span className="text-[11px] text-muted-foreground tabular-nums shrink-0">
                                  {asset.updatedAt}
                                </span>
                              </div>
                            </div>
                          </button>

                          <Tooltip content="Summarize with Copilot" side="left">
                            <button
                              type="button"
                              aria-label={`Summarize ${asset.title} with Copilot`}
                              onClick={() =>
                                handleHandoffToCopilot(`Summarize ${asset.title}`, 'files')
                              }
                              className={hoverSparkleBtnClass}
                            >
                              <Sparkles className="h-3.5 w-3.5" />
                            </button>
                          </Tooltip>
                        </div>
                      );
                    })
                  )}
                  {scopedProject && recentAccessibleAssets.length > 0 && hiddenAssetsCount > 0 && (
                    <div className="px-4 py-2 bg-muted/20 text-xs text-muted-foreground flex items-center justify-between gap-2 tabular-nums">
                      <span>
                        {hiddenAssetsCount} more {hiddenAssetsCount === 1 ? 'file' : 'files'} in other projects
                      </span>
                      <button
                        type="button"
                        onClick={() => setActiveProjectScope(null)}
                        className="font-medium text-primary hover:underline cursor-pointer shrink-0"
                      >
                        View all
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>
    );
  }

  // ===========================================================================
  // STATE 2: ACTIVE CONVERSATION VIEW (62% Inline Chat + 38% Manual Rail)
  // ===========================================================================
  return (
    <div className="h-full flex flex-col lg:flex-row bg-background overflow-y-auto lg:overflow-hidden">
      {/* LEFT ZONE (~62%): Inline Copilot Workspace */}
      <section className="flex-1 min-w-0 min-h-0 flex flex-col bg-background">
        {/* Top Header */}
        <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            {selectedHomeAgent ? (
              <>
                <AgentAvatar
                  icon={selectedHomeAgent.icon}
                  tone={selectedHomeAgent.accentTone}
                  size="xs"
                />
                <span className="text-sm font-semibold text-foreground shrink-0">
                  {selectedHomeAgent.name}
                </span>
              </>
            ) : (
              <>
                <span className="h-6 w-6 rounded-md bg-primary/10 text-primary inline-flex items-center justify-center shrink-0">
                  <Sparkles className="h-3 w-3" />
                </span>
                <span className="text-sm font-semibold text-foreground shrink-0">Copilot</span>
              </>
            )}
            {scopedProject && (
              <Tooltip
                content={scopedProject.description || 'Active project scope'}
                side="bottom"
              >
                <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[11px] font-medium text-foreground shrink-0">
                  <span
                    className="h-1.5 w-1.5 rounded-full shrink-0"
                    style={{ backgroundColor: scopedProject.color }}
                  />
                  <span className="truncate max-w-[120px]">{scopedProject.name}</span>
                </span>
              </Tooltip>
            )}
            <span className="text-muted-foreground/40 text-sm select-none shrink-0">·</span>
            <span className="text-xs font-medium text-muted-foreground truncate">
              {activeSession?.title ?? 'Conversation'}
            </span>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {renderHistoryMenu('end', false)}

            <Tooltip content="New chat" side="bottom">
              <button
                type="button"
                aria-label="New chat"
                onClick={handleNewChat}
                className={iconBtnClass}
              >
                <SquarePen className="h-4 w-4" />
              </button>
            </Tooltip>
          </div>
        </header>

        {/* Inline Conversation Canvas */}
        <div className="flex-1 min-h-0 overflow-y-auto px-6 py-6">
          <div className="max-w-2xl mx-auto">
            {copilotMessages.length === 0 ? (
              <div className="py-10 space-y-4 text-center">
                <p className="text-sm text-muted-foreground">
                  Ask Copilot anything, or return to Home overview.
                </p>
                {renderSummaryLine(true)}
              </div>
            ) : (
              <CopilotMessageList
                messages={copilotMessages}
                agents={agents}
                onConfirmAction={confirmCopilotAction}
                onDismissAction={dismissCopilotAction}
                onNavigate={navigateToEntity}
                variant="inline"
                scrollEndRef={messagesEndRef}
              />
            )}
          </div>
        </div>

        {/* Bottom Multi-Line Composer */}
        <div className="px-6 pb-5 pt-2 shrink-0">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleSendPrompt();
            }}
            className="max-w-2xl mx-auto rounded-2xl border border-border bg-card shadow-sm focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-primary/10 transition-[border-color,box-shadow] duration-150"
          >
            {selectedHomeAgent && (
              <div className="px-4 pt-2.5 pb-0.5 flex items-center justify-between gap-2">
                <span
                  title={selectedHomeAgent.name}
                  className="inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-primary/8 px-2.5 py-0.5 text-xs font-medium text-primary"
                >
                  <AgentAvatar
                    icon={selectedHomeAgent.icon}
                    tone={selectedHomeAgent.accentTone}
                    size="xs"
                    className="h-4 w-4"
                  />
                  <span className="font-mono">@{selectedHomeAgent.handle}</span>
                  <button
                    type="button"
                    aria-label="Clear selected agent"
                    onClick={() => setHomeSelectedAgentId(null)}
                    className="ml-0.5 rounded-full p-0.5 hover:bg-primary/15 cursor-pointer"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              </div>
            )}

            <textarea
              ref={composerRef}
              rows={2}
              value={promptInput}
              onChange={(e) => setPromptInput(e.target.value)}
              onKeyDown={handleComposerKeyDown}
              placeholder={
                selectedHomeAgent
                  ? `Message @${selectedHomeAgent.handle} (${selectedHomeAgent.name})...`
                  : 'Ask Copilot anything, or tell it what to do...'
              }
              className="w-full resize-none bg-transparent px-4 pt-3.5 pb-1.5 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none"
            />

            <div className="px-3 pb-2.5 pt-1 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 flex-wrap">
                {renderAgentSelectorMenu('top')}
                {!selectedHomeAgent && renderScopeMenu('top')}

                <Tooltip content="Only searches files and spaces you have access to" side="top">
                  <span
                    role="img"
                    aria-label="Workspace access scope"
                    className="size-7 rounded-md text-muted-foreground/80 inline-flex items-center justify-center"
                  >
                    <Lock className="h-3.5 w-3.5" />
                  </span>
                </Tooltip>
              </div>

              <Tooltip content="Send" shortcut="↵" side="top">
                <button
                  type="submit"
                  disabled={!promptInput.trim()}
                  aria-label="Send message"
                  className="size-8 rounded-lg bg-primary text-primary-foreground inline-flex items-center justify-center transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] disabled:opacity-40 disabled:pointer-events-none cursor-pointer shrink-0"
                >
                  <ArrowUp className="h-4 w-4" />
                </button>
              </Tooltip>
            </div>
          </form>
        </div>
      </section>

      {/* RIGHT ZONE (~38%): Manual Control Rail */}
      <aside className="w-full lg:w-[38%] lg:min-w-[360px] lg:max-w-[430px] shrink-0 min-h-0 border-t lg:border-t-0 lg:border-l border-border bg-muted/20 flex flex-col overflow-hidden">
        {/* Slim Rail Header */}
        <header className="h-14 px-4 border-b border-border flex items-center justify-between gap-2 shrink-0">
          {/* Compact Segmented Tabs */}
          <SegmentedControl<RailTab>
            size="sm"
            value={railTab}
            onValueChange={setRailTab}
            ariaLabel="Right rail view"
            options={[
              {
                value: 'inbox',
                label: 'Inbox',
                count: inboxBadgeCount > 0 ? inboxBadgeCount : undefined,
              },
              { value: 'today', label: 'Today' },
              { value: 'files', label: 'Files' },
            ]}
          />

          {/* DND Toggle + + New Menu */}
          <div className="flex items-center gap-1.5 shrink-0">
            {renderDndButton(false)}
            {renderNewMenu()}
          </div>
        </header>

        {/* Compact Live Meeting Strip */}
        {liveMeeting && (
          <div className="px-4 py-2.5 border-b border-border bg-card/70 flex items-center justify-between gap-2.5 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <span className="h-2 w-2 rounded-full bg-rose-500 shrink-0" aria-label="Live now" />
              <span className="text-xs font-medium text-foreground truncate">
                {liveMeeting.title}
              </span>
              <span className="text-[11px] text-muted-foreground font-mono tabular-nums shrink-0">
                14:00
              </span>
            </div>
            <Button
              variant="default"
              size="sm"
              onClick={() => navigateToEntity('meetings', liveMeeting.id)}
              className="h-7 px-2.5 text-xs shrink-0"
            >
              Join
            </Button>
          </div>
        )}

        {/* Scrollable Tab Content */}
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3">
          {railTab === 'inbox' && (
            <>
              <div className="flex items-center justify-between gap-2">
                <SegmentedControl<InboxSubFilter>
                  size="sm"
                  value={inboxFilter}
                  onValueChange={setInboxFilter}
                  ariaLabel="Filter inbox"
                  options={[
                    { value: 'all', label: 'All' },
                    { value: 'mentions', label: 'Mentions' },
                    {
                      value: 'approvals',
                      label: 'Approvals',
                      count: pendingApprovals.length > 0 ? pendingApprovals.length : undefined,
                    },
                  ]}
                />

                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={markAllNotificationsRead}
                    className="text-xs font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                  >
                    Mark all read
                  </button>
                )}
              </div>

              {/* Pending Approvals Cards */}
              {(inboxFilter === 'all' || inboxFilter === 'approvals') &&
                pendingApprovals.map((apr) => {
                  const reqUser = getUserById(apr.requesterId);
                  return (
                    <div
                      key={apr.id}
                      className="group rounded-xl border border-border bg-card p-3 space-y-2.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-start gap-2.5 min-w-0">
                          <UserAvatar user={reqUser} size="sm" />
                          <div className="min-w-0">
                            <button
                              type="button"
                              onClick={() => navigateToEntity('approvals', apr.id)}
                              className="text-left text-sm font-medium text-foreground hover:text-primary transition-colors truncate block max-w-full cursor-pointer"
                            >
                              {apr.title}
                            </button>
                            <p className="text-xs text-muted-foreground tabular-nums truncate mt-0.5">
                              {reqUser.name}
                              {apr.amount ? ` · ${apr.amount}` : ` · ${apr.category}`}
                            </p>
                          </div>
                        </div>

                        <Tooltip content="Ask Copilot to review" side="left">
                          <button
                            type="button"
                            aria-label={`Ask Copilot to review ${apr.title}`}
                            onClick={() =>
                              handleHandoffToCopilot(
                                `Review approval request: ${apr.title}`,
                                'tasks'
                              )
                            }
                            className={hoverSparkleBtnClass}
                          >
                            <Sparkles className="h-3.5 w-3.5" />
                          </button>
                        </Tooltip>
                      </div>

                      <div className="flex items-center gap-2">
                        <Button
                          variant="default"
                          size="sm"
                          onClick={() => decideApproval(apr.id, 'approved')}
                          className="h-7 px-2.5 text-xs"
                        >
                          <Check className="h-3.5 w-3.5" />
                          <span>Approve</span>
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => decideApproval(apr.id, 'rejected')}
                          className="h-7 px-2.5 text-xs hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive"
                        >
                          <X className="h-3.5 w-3.5" />
                          <span>Reject</span>
                        </Button>
                      </div>
                    </div>
                  );
                })}

              {/* Notifications & Mentions */}
              {visibleNotifications.length > 0 && (
                <div className="rounded-xl border border-border bg-card divide-y divide-border overflow-hidden">
                  {visibleNotifications.map((notif) => {
                    const actor = getUserById(notif.actorId);
                    return (
                      <div
                        key={notif.id}
                        className="group px-3.5 py-3 flex items-start justify-between gap-2 hover:bg-muted/35 transition-colors"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            markNotificationRead(notif.id);
                            navigateToEntity(notif.targetModule, notif.targetEntityId);
                          }}
                          className="flex-1 min-w-0 flex items-start gap-2.5 text-left cursor-pointer"
                        >
                          <div className="relative shrink-0 mt-0.5">
                            <UserAvatar user={actor} size="sm" />
                            {notif.unread && (
                              <span
                                className="absolute -left-1.5 top-1/2 -translate-y-1/2 h-1.5 w-1.5 rounded-full bg-primary"
                                aria-label="Unread"
                              />
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p
                              className={cn(
                                'text-sm truncate',
                                notif.unread
                                  ? 'font-semibold text-foreground'
                                  : 'font-medium text-foreground/85'
                              )}
                            >
                              {notif.title}
                            </p>
                            <p className="text-xs text-muted-foreground truncate mt-0.5">
                              {notif.preview}
                            </p>
                          </div>
                        </button>

                        <div className="flex items-center gap-1 shrink-0">
                          <Tooltip content="Ask Copilot about this" side="left">
                            <button
                              type="button"
                              aria-label={`Ask Copilot about ${notif.title}`}
                              onClick={() => {
                                markNotificationRead(notif.id);
                                handleHandoffToCopilot(
                                  `Summarize and suggest next steps for: ${notif.title} (${notif.preview})`,
                                  'comms'
                                );
                              }}
                              className={hoverSparkleBtnClass}
                            >
                              <Sparkles className="h-3.5 w-3.5" />
                            </button>
                          </Tooltip>
                          <span className="text-[11px] text-muted-foreground tabular-nums">
                            {notif.timestamp}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {inboxFilter === 'all' &&
                pendingApprovals.length === 0 &&
                visibleNotifications.length === 0 && (
                  <div className="rounded-xl border border-border bg-card px-4 py-8 text-center text-sm text-muted-foreground">
                    Your inbox is clear.
                  </div>
                )}

              {inboxFilter === 'approvals' && pendingApprovals.length === 0 && (
                <div className="rounded-xl border border-border bg-card px-4 py-8 text-center text-sm text-muted-foreground">
                  You’re all caught up on approvals.
                </div>
              )}

              {inboxFilter === 'mentions' && visibleNotifications.length === 0 && (
                <div className="rounded-xl border border-border bg-card px-4 py-8 text-center text-sm text-muted-foreground">
                  No recent mentions or comments.
                </div>
              )}
            </>
          )}

          {railTab === 'today' && (
            <>
              {/* Open Tasks */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    My Open Tasks
                  </h2>
                  <button
                    type="button"
                    onClick={() => setActiveModule('tasks')}
                    className="text-xs font-medium text-muted-foreground hover:text-foreground transition-colors inline-flex items-center gap-1 cursor-pointer"
                  >
                    <span>View all</span>
                    <ArrowRight className="h-3 w-3" />
                  </button>
                </div>

                <div className="rounded-xl border border-border bg-card divide-y divide-border overflow-hidden">
                  {openTasks.length === 0 ? (
                    <div className="px-3.5 py-4 text-sm text-muted-foreground flex items-center justify-between gap-2">
                      <span>
                        {scopedProject
                          ? `No open tasks in ${scopedProject.name}.`
                          : 'All tasks completed.'}
                      </span>
                      {scopedProject && hiddenTasksCount > 0 && (
                        <button
                          type="button"
                          onClick={() => setActiveProjectScope(null)}
                          className="text-xs font-medium text-primary hover:underline cursor-pointer shrink-0"
                        >
                          Show all
                        </button>
                      )}
                    </div>
                  ) : (
                    openTasks.slice(0, 6).map((t) => {
                      const overdue = isTaskOverdue(t.dueDate, t.completed, t.status);
                      const dueToday = isTaskDueToday(t.dueDate, t.completed, t.status);
                      const dueLabel = formatTaskDueDate(t.dueDate, {
                        completed: t.completed,
                        status: t.status,
                        includeOverduePrefix: true,
                      });
                      return (
                        <div
                          key={t.id}
                          className="group px-3.5 py-2.5 flex items-center justify-between gap-2 hover:bg-muted/35 transition-colors"
                        >
                          <div className="flex items-center gap-2.5 min-w-0 flex-1">
                            <input
                              type="checkbox"
                              checked={t.completed}
                              onChange={() => toggleTask(t.id)}
                              aria-label={`Complete ${t.title}`}
                              className="h-4 w-4 rounded border-input accent-primary cursor-pointer shrink-0"
                            />
                            <button
                              type="button"
                              onClick={() => navigateToEntity('tasks', t.id)}
                              className="text-left text-sm font-medium text-foreground hover:text-primary transition-colors truncate cursor-pointer min-w-0"
                            >
                              {t.title}
                            </button>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <Tooltip content="Ask Copilot about this task" side="left">
                              <button
                                type="button"
                                aria-label={`Ask Copilot about ${t.title}`}
                                onClick={() =>
                                  handleHandoffToCopilot(
                                    `Help me check status and next steps for task: ${t.title}`,
                                    'tasks'
                                  )
                                }
                                className={hoverSparkleBtnClass}
                              >
                                <Sparkles className="h-3.5 w-3.5" />
                              </button>
                            </Tooltip>

                            {t.dueDate && (
                              <span
                                className={cn(
                                  'shrink-0 text-[11px] font-medium tabular-nums rounded px-1.5 py-0.5',
                                  overdue
                                    ? 'bg-red-500/12 text-red-600 dark:text-red-400'
                                    : dueToday
                                      ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                      : 'text-muted-foreground'
                                )}
                              >
                                {dueLabel}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                  {scopedProject && openTasks.length > 0 && hiddenTasksCount > 0 && (
                    <div className="px-3.5 py-2 bg-muted/20 text-xs text-muted-foreground flex items-center justify-between gap-2 tabular-nums">
                      <span>
                        {hiddenTasksCount} more in other projects
                      </span>
                      <button
                        type="button"
                        onClick={() => setActiveProjectScope(null)}
                        className="font-medium text-primary hover:underline cursor-pointer shrink-0"
                      >
                        View all
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {/* Today's Schedule */}
              <div className="space-y-2 pt-1">
                <div className="flex items-center justify-between">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Schedule
                  </h2>
                  <button
                    type="button"
                    onClick={() => setActiveModule('calendar')}
                    className="text-xs font-medium text-muted-foreground hover:text-foreground transition-colors inline-flex items-center gap-1 cursor-pointer"
                  >
                    <span>Calendar</span>
                    <ArrowRight className="h-3 w-3" />
                  </button>
                </div>

                <div className="rounded-xl border border-border bg-card divide-y divide-border overflow-hidden">
                  {todayEvents.length === 0 ? (
                    <div className="px-3.5 py-4 text-sm text-muted-foreground">
                      No meetings scheduled for today.
                    </div>
                  ) : (
                    todayEvents.map((ev) => {
                      const wholeHour = Math.floor(ev.startHour);
                      const mins = Math.round((ev.startHour - wholeHour) * 60);
                      const timeStr = `${String(wholeHour).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
                      return (
                        <div
                          key={ev.id}
                          className="px-3.5 py-2.5 flex items-center justify-between gap-2.5 hover:bg-muted/35 transition-colors"
                        >
                          <button
                            type="button"
                            onClick={() =>
                              ev.meetingId
                                ? navigateToEntity('meetings', ev.meetingId)
                                : setActiveModule('calendar')
                            }
                            className="flex-1 min-w-0 flex items-baseline gap-2.5 text-left cursor-pointer"
                          >
                            <span className="font-mono text-xs text-muted-foreground tabular-nums shrink-0">
                              {timeStr}
                            </span>
                            <div className="min-w-0">
                              <p className="text-sm font-medium text-foreground truncate">
                                {ev.title}
                              </p>
                              {ev.location && (
                                <p className="text-xs text-muted-foreground truncate">
                                  {ev.location}
                                </p>
                              )}
                            </div>
                          </button>

                          {ev.meetingId ? (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => navigateToEntity('meetings', ev.meetingId)}
                              className="h-7 px-2.5 text-xs shrink-0"
                            >
                              Join
                            </Button>
                          ) : (
                            <Calendar className="h-3.5 w-3.5 text-muted-foreground/60 shrink-0" />
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </>
          )}

          {railTab === 'files' && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Recent Files
                </h2>
                <button
                  type="button"
                  onClick={() => setActiveModule('workspace')}
                  className="text-xs font-medium text-muted-foreground hover:text-foreground transition-colors inline-flex items-center gap-1 cursor-pointer"
                >
                  <span>All files</span>
                  <ArrowRight className="h-3 w-3" />
                </button>
              </div>

              <div className="rounded-xl border border-border bg-card divide-y divide-border overflow-hidden">
                {recentAccessibleAssets.length === 0 ? (
                  <div className="px-3.5 py-6 text-center text-sm text-muted-foreground space-y-2">
                    <p>
                      {scopedProject
                        ? `No files linked to ${scopedProject.name} yet.`
                        : 'No accessible files yet.'}
                    </p>
                    {scopedProject && hiddenAssetsCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setActiveProjectScope(null)}
                        className="text-xs font-medium text-primary hover:underline cursor-pointer"
                      >
                        Show all projects
                      </button>
                    )}
                  </div>
                ) : (
                  recentAccessibleAssets.map((asset) => {
                    const space = asset.spaceId
                      ? spaces.find((s) => s.id === asset.spaceId)
                      : undefined;
                    return (
                      <div
                        key={asset.id}
                        className="group px-3.5 py-2.5 hover:bg-muted/35 flex items-center justify-between gap-2 transition-colors"
                      >
                        <button
                          type="button"
                          onClick={() => openWorkspaceAsset(asset.id)}
                          className="flex-1 min-w-0 flex items-center gap-2.5 text-left cursor-pointer"
                        >
                          <AssetIcon type={asset.type} size="sm" />
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-medium text-foreground truncate">
                              {asset.title}
                            </p>
                            <div className="flex items-center gap-1.5 mt-0.5">
                              {space && (
                                <span className="inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground truncate max-w-[140px]">
                                  {space.name}
                                </span>
                              )}
                              <span className="text-[11px] text-muted-foreground tabular-nums shrink-0">
                                {asset.updatedAt}
                              </span>
                            </div>
                          </div>
                        </button>

                        <Tooltip content="Summarize with Copilot" side="left">
                          <button
                            type="button"
                            aria-label={`Summarize ${asset.title} with Copilot`}
                            onClick={() =>
                              handleHandoffToCopilot(`Summarize ${asset.title}`, 'files')
                            }
                            className={hoverSparkleBtnClass}
                          >
                            <Sparkles className="h-3.5 w-3.5" />
                          </button>
                        </Tooltip>
                      </div>
                    );
                  })
                )}
                {scopedProject && recentAccessibleAssets.length > 0 && hiddenAssetsCount > 0 && (
                  <div className="px-3.5 py-2 bg-muted/20 text-xs text-muted-foreground flex items-center justify-between gap-2 tabular-nums">
                    <span>
                      {hiddenAssetsCount} more in other projects
                    </span>
                    <button
                      type="button"
                      onClick={() => setActiveProjectScope(null)}
                      className="font-medium text-primary hover:underline cursor-pointer shrink-0"
                    >
                      View all
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </aside>
    </div>
  );
};
