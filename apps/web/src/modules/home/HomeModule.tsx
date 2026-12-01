import React, { useMemo, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import {
  ArrowRight,
  ArrowUp,
  Bell,
  BellOff,
  Check,
  ChevronDown,
  Database,
  History,
  MessageSquarePlus,
  Plus,
  Sparkles,
  X,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type { WorkspaceAssetType } from '../../types/achilles';
import { ASSET_META, AssetIcon } from '../../components/ui/AssetBadge';
import { Button, buttonVariants } from '../../components/ui/button';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { cn } from '../../lib/cn';
import { canViewAsset } from '../../lib/permissions';
import {
  compareByDueDate,
  formatTaskDueDate,
  isTaskDueToday,
  isTaskOverdue,
} from '../../lib/taskDates';

type InboxTab = 'all' | 'mentions' | 'approvals';

export const HomeModule: React.FC = () => {
  const {
    currentUser,
    assets,
    spaces,
    teams,
    openWorkspaceAsset,
    createWorkspaceAsset,
    openBaseTemplateModal,
    openCreateGroupModal,
    approvals,
    decideApproval,
    tasks,
    toggleTask,
    calendarEvents,
    getUserById,
    setActiveModule,
    navigateToEntity,
    setCopilotOpen,
    sendCopilotPrompt,
    copilotSessions,
    selectCopilotSession,
    startNewCopilotSession,
    notifications,
    markNotificationRead,
    markAllNotificationsRead,
    dndEnabled,
    toggleDnd,
  } = useAchilles();

  const [promptInput, setPromptInput] = useState('');
  const [inboxTab, setInboxTab] = useState<InboxTab>('all');

  const recentAccessibleAssets = useMemo(
    () =>
      assets
        .filter((a) => canViewAsset(currentUser, a, spaces, teams))
        .slice(0, 5),
    [assets, currentUser, spaces, teams]
  );

  const firstName = currentUser.name.split(' ')[0];
  const pendingApprovals = useMemo(
    () => approvals.filter((a) => a.status === 'pending'),
    [approvals]
  );
  const openTasks = useMemo(
    () =>
      tasks
        .filter(
          (t) =>
            !t.completed &&
            t.issueType !== 'epic' &&
            t.status !== 'triage' &&
            t.status !== 'declined'
        )
        .sort(compareByDueDate)
        .slice(0, 3),
    [tasks]
  );
  const todayEvents = useMemo(() => calendarEvents.slice(0, 3), [calendarEvents]);

  const visibleNotifications = useMemo(() => {
    if (inboxTab === 'approvals') return [];
    if (inboxTab === 'mentions') {
      return notifications.filter((n) => n.kind === 'mention' || n.kind === 'comment');
    }
    return notifications;
  }, [notifications, inboxTab]);

  const unreadCount = useMemo(
    () => notifications.filter((n) => n.unread).length,
    [notifications]
  );

  const handleQuickPrompt = (e: React.FormEvent) => {
    e.preventDefault();
    const text = promptInput.trim();
    if (!text) return;
    setCopilotOpen(true);
    sendCopilotPrompt(text);
    setPromptInput('');
  };

  return (
    <div className="h-full overflow-y-auto bg-muted/25">
      <div className="max-w-5xl mx-auto px-6 py-7 pb-24 space-y-5">
        {/* Top Row: Greeting + 3 Clean Controls */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold tracking-[-0.02em] text-foreground">
            Good afternoon, {firstName}
          </h1>

          <div className="flex items-center gap-2">
            {/* DND Toggle */}
            <Button
              variant="outline"
              size="sm"
              onClick={toggleDnd}
              className={
                dndEnabled
                  ? 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                  : 'text-muted-foreground'
              }
              title={dndEnabled ? 'Disable Do Not Disturb' : 'Enable Do Not Disturb'}
            >
              {dndEnabled ? (
                <BellOff className="h-3.5 w-3.5" />
              ) : (
                <Bell className="h-3.5 w-3.5" />
              )}
              <span>{dndEnabled ? 'DND On' : 'DND'}</span>
            </Button>

            {/* Copilot History Dropdown */}
            <Menu.Root>
              <Menu.Trigger
                className={cn(
                  buttonVariants({ variant: 'outline', size: 'sm' }),
                  'text-muted-foreground'
                )}
              >
                <History className="h-3.5 w-3.5" />
                <span>History</span>
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Positioner sideOffset={6} align="end" className="z-50">
                  <Menu.Popup className="w-64 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                    <Menu.Item
                      onClick={() => {
                        startNewCopilotSession();
                        setCopilotOpen(true);
                      }}
                      className="flex items-center gap-2 rounded-md px-2.5 py-2 text-sm font-medium text-primary cursor-pointer outline-none data-[highlighted]:bg-accent"
                    >
                      <Plus className="h-4 w-4" />
                      <span>New Copilot chat</span>
                    </Menu.Item>
                    <div className="my-1 border-t border-border" />
                    {copilotSessions.map((session) => (
                      <Menu.Item
                        key={session.id}
                        onClick={() => {
                          selectCopilotSession(session.id);
                          setCopilotOpen(true);
                        }}
                        className="flex items-center justify-between gap-2 rounded-md px-2.5 py-2 text-sm text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                      >
                        <span className="truncate font-medium">{session.title}</span>
                        <span className="text-xs text-muted-foreground shrink-0 tabular-nums">
                          {session.updatedAt}
                        </span>
                      </Menu.Item>
                    ))}
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>

            {/* Single + New Menu */}
            <Menu.Root>
              <Menu.Trigger className={cn(buttonVariants({ variant: 'default', size: 'sm' }))}>
                <Plus className="h-3.5 w-3.5" />
                <span>New</span>
                <ChevronDown className="h-3.5 w-3.5 opacity-80" />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Positioner sideOffset={6} align="end" className="z-50">
                  <Menu.Popup className="w-52 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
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
                          className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                        >
                          <meta.Icon className={`h-4 w-4 ${meta.colorClass}`} />
                          <span>{label}</span>
                        </Menu.Item>
                      );
                    })}
                    <Menu.Item
                      onClick={() => openBaseTemplateModal()}
                      className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                    >
                      <Database className="h-4 w-4 text-foreground/75" />
                      <span>New Base</span>
                    </Menu.Item>
                    <div className="my-1 border-t border-border" />
                    <Menu.Item
                      onClick={() => openCreateGroupModal([])}
                      className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                    >
                      <MessageSquarePlus className="h-4 w-4 text-primary" />
                      <span>New Group Chat</span>
                    </Menu.Item>
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
          </div>
        </div>

        {/* Compact 1-Line Quick AI Bar */}
        <form
          onSubmit={handleQuickPrompt}
          className="rounded-xl border border-border bg-card shadow-2xs px-4 py-2 flex items-center gap-2.5 focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-primary/10 transition-[border-color,box-shadow] duration-150"
        >
          <Sparkles className="h-4 w-4 text-muted-foreground shrink-0" />
          <input
            type="text"
            value={promptInput}
            onChange={(e) => setPromptInput(e.target.value)}
            placeholder="Ask Copilot to summarize threads, draft docs, or check approvals..."
            className="flex-1 h-9 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <button
            type="submit"
            disabled={!promptInput.trim()}
            className="h-8 px-3 rounded-md bg-primary text-primary-foreground text-xs font-medium inline-flex items-center gap-1 transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] disabled:opacity-40 disabled:pointer-events-none cursor-pointer shrink-0"
          >
            <ArrowUp className="h-3.5 w-3.5" />
            <span>Ask</span>
          </button>
        </form>

        {/* 2-Column Workspace Focus */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
          {/* Left: Unified Inbox */}
          <section className="lg:col-span-2 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1 rounded-lg bg-muted/70 p-0.5">
                {(
                  [
                    { id: 'all', label: 'All' },
                    { id: 'mentions', label: 'Mentions' },
                    { id: 'approvals', label: `Approvals${pendingApprovals.length > 0 ? ` (${pendingApprovals.length})` : ''}` },
                  ] as { id: InboxTab; label: string }[]
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setInboxTab(tab.id)}
                    className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors duration-150 cursor-pointer ${
                      inboxTab === tab.id
                        ? 'bg-background text-foreground shadow-2xs'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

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

            <div className="rounded-lg border border-border bg-card divide-y divide-border">
              {/* Compact 1-row Live Meeting Strip */}
              {inboxTab === 'all' && (
                <div className="px-4 py-3 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="h-2 w-2 rounded-full bg-rose-500 shrink-0" title="Live now" />
                    <p className="text-sm font-medium text-foreground truncate">
                      Weekly Product Sync
                      <span className="text-xs text-muted-foreground font-normal font-mono tabular-nums ml-2">
                        14:00 – 15:00
                      </span>
                    </p>
                  </div>
                  <Button
                    variant="default"
                    size="sm"
                    onClick={() => navigateToEntity('meetings', 'mtg-1')}
                    className="shrink-0"
                  >
                    Join
                  </Button>
                </div>
              )}

              {/* Unified Notifications */}
              {visibleNotifications.map((notif) => {
                const actor = getUserById(notif.actorId);
                return (
                  <button
                    key={notif.id}
                    type="button"
                    onClick={() => {
                      markNotificationRead(notif.id);
                      navigateToEntity(notif.targetModule, notif.targetEntityId);
                    }}
                    className="w-full px-4 py-3.5 flex items-start justify-between gap-3 text-left hover:bg-muted/35 transition-colors cursor-pointer"
                  >
                    <div className="flex items-start gap-3 min-w-0">
                      <div className="relative shrink-0 mt-0.5">
                        <UserAvatar user={actor} size="sm" />
                        {notif.unread && (
                          <span
                            className="absolute -left-1.5 top-1/2 -translate-y-1/2 h-1.5 w-1.5 rounded-full bg-primary"
                            aria-label="Unread"
                          />
                        )}
                      </div>
                      <div className="min-w-0">
                        <p
                          className={`text-sm truncate ${
                            notif.unread ? 'font-semibold text-foreground' : 'font-medium text-foreground/85'
                          }`}
                        >
                          {notif.title}
                        </p>
                        <p className="text-xs text-muted-foreground truncate mt-0.5">
                          {notif.preview}
                        </p>
                      </div>
                    </div>
                    <span className="text-xs text-muted-foreground tabular-nums shrink-0">
                      {notif.timestamp}
                    </span>
                  </button>
                );
              })}

              {/* Pending Approvals Inline Rows */}
              {(inboxTab === 'all' || inboxTab === 'approvals') &&
                pendingApprovals.map((apr) => {
                  const reqUser = getUserById(apr.requesterId);
                  return (
                    <div
                      key={apr.id}
                      className="px-4 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <UserAvatar user={reqUser} size="sm" />
                        <div className="min-w-0">
                          <button
                            type="button"
                            onClick={() => navigateToEntity('approvals', apr.id)}
                            className="text-left text-sm font-medium text-foreground hover:text-primary transition-colors truncate block max-w-full cursor-pointer"
                          >
                            {apr.title}
                          </button>
                          <p className="text-xs text-muted-foreground tabular-nums mt-0.5 truncate">
                            {reqUser.name}
                            {apr.amount ? ` · ${apr.amount}` : ''}
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => decideApproval(apr.id, 'rejected')}
                          className="hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive"
                        >
                          <X className="h-3.5 w-3.5" />
                          Reject
                        </Button>
                        <Button
                          variant="default"
                          size="sm"
                          onClick={() => decideApproval(apr.id, 'approved')}
                        >
                          <Check className="h-3.5 w-3.5" />
                          Approve
                        </Button>
                      </div>
                    </div>
                  );
                })}

              {inboxTab === 'approvals' && pendingApprovals.length === 0 && (
                <div className="px-4 py-8 text-center text-sm text-muted-foreground">
                  You’re all caught up on approvals.
                </div>
              )}

              {inboxTab === 'mentions' && visibleNotifications.length === 0 && (
                <div className="px-4 py-8 text-center text-sm text-muted-foreground">
                  No recent mentions or comments.
                </div>
              )}
            </div>
          </section>

          {/* Right: Recent Files & Today */}
          <aside className="space-y-6">
            {/* Recent Files */}
            <div className="space-y-2.5">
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

              <div className="rounded-lg border border-border bg-card divide-y divide-border">
                {recentAccessibleAssets.map((asset) => (
                  <button
                    key={asset.id}
                    type="button"
                    onClick={() => openWorkspaceAsset(asset.id)}
                    className="w-full px-3.5 py-2.5 hover:bg-muted/35 flex items-center justify-between gap-2.5 text-left transition-colors cursor-pointer"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <AssetIcon type={asset.type} size="sm" />
                      <span className="text-sm font-medium text-foreground truncate">
                        {asset.title}
                      </span>
                    </div>
                    <span className="text-xs text-muted-foreground shrink-0 tabular-nums">
                      {asset.updatedAt}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            {/* Today: Events + Top 3 Open Tasks */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Today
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

              <div className="rounded-lg border border-border bg-card divide-y divide-border">
                {todayEvents.map((ev) => {
                  const wholeHour = Math.floor(ev.startHour);
                  const mins = Math.round((ev.startHour - wholeHour) * 60);
                  const timeStr = `${String(wholeHour).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
                  return (
                    <button
                      key={ev.id}
                      type="button"
                      onClick={() => setActiveModule('calendar')}
                      className="w-full px-3.5 py-2.5 hover:bg-muted/35 flex items-baseline gap-3 text-left transition-colors cursor-pointer"
                    >
                      <span className="font-mono text-xs text-muted-foreground tabular-nums shrink-0">
                        {timeStr}
                      </span>
                      <span className="text-sm font-medium text-foreground truncate">
                        {ev.title}
                      </span>
                    </button>
                  );
                })}

                <div className="px-3.5 py-2 bg-muted/25 flex items-center justify-between">
                  <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Open Tasks
                  </span>
                  <button
                    type="button"
                    onClick={() => setActiveModule('tasks')}
                    className="text-xs font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                  >
                    View all
                  </button>
                </div>

                {openTasks.length === 0 ? (
                  <div className="px-3.5 py-3 text-sm text-muted-foreground">
                    All tasks completed.
                  </div>
                ) : (
                  openTasks.map((t) => {
                    const overdue = isTaskOverdue(t.dueDate, t.completed, t.status);
                    const dueToday = isTaskDueToday(t.dueDate, t.completed, t.status);
                    const dueLabel = formatTaskDueDate(t.dueDate, {
                      completed: t.completed,
                      status: t.status,
                      includeOverduePrefix: true,
                    });
                    return (
                      <label
                        key={t.id}
                        className="px-3.5 py-2.5 flex items-center justify-between gap-2.5 hover:bg-muted/35 transition-colors cursor-pointer"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={t.completed}
                            onChange={() => toggleTask(t.id)}
                            className="h-4 w-4 rounded border-input accent-primary cursor-pointer shrink-0"
                          />
                          <span className="text-sm font-medium text-foreground truncate">
                            {t.title}
                          </span>
                        </div>
                        {t.dueDate && (
                          <span
                            className={`shrink-0 text-[11px] font-medium tabular-nums rounded px-1.5 py-0.5 ${
                              overdue
                                ? 'bg-red-500/12 text-red-600 dark:text-red-400'
                                : dueToday
                                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                  : 'text-muted-foreground'
                            }`}
                          >
                            {dueLabel}
                          </span>
                        )}
                      </label>
                    );
                  })
                )}
              </div>
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
};
