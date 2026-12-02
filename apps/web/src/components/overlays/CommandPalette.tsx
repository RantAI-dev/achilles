import React, { useMemo, useState } from 'react';
import { Command } from 'cmdk';
import {
  BookOpen,
  Bot,
  Calendar,
  CheckCircle2,
  CheckSquare,
  Mail,
  Search,
  Sparkles,
  User,
  Video,
  X,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import {
  canViewAgent,
  canViewApproval,
  canViewAsset,
  canViewChannel,
  canViewEmail,
  canViewMeeting,
  canViewProject,
  getAllowedAgentVisibilities,
  getCalendarEventVisibility,
  getChannelUnreadCount,
  getCollaboratorIdsForGuest,
  getDmPartnerId,
  isOrgAdmin,
} from '../../lib/permissions';
import { formatHour, formatShortDate } from '../../lib/schedule';
import type { TaskProject } from '../../types/achilles';
import { AgentAvatar } from '../ui/AgentAvatar';
import { AssetIcon } from '../ui/AssetBadge';
import { Dialog, DialogContent } from '../ui/dialog';
import { GroupAvatar } from '../ui/GroupAvatar';
import { UserAvatar } from '../ui/UserAvatar';
import { formatTaskDueDate } from '../../lib/taskDates';

interface QuickAction {
  id: string;
  label: string;
  hint: string;
  keywords: string;
  Icon: React.FC<{ className?: string }>;
  iconClass: string;
  run: () => void;
}

export const CommandPalette: React.FC = () => {
  const {
    searchOpen,
    setSearchOpen,
    currentUser,
    assets,
    spaces,
    teams,
    projects,
    agents,
    activeProjectScope,
    setActiveProjectScope,
    channels,
    tasks,
    approvals,
    calendarEvents,
    setCalendarSelectedDate,
    meetings,
    users,
    emails,
    getUserById,
    navigateToEntity,
    setActiveModule,
    openWorkspaceAsset,
    openDmWithUser,
    openDocsSection,
    openAgent,
    openComposeMail,
    setCopilotOpen,
    sendCopilotPrompt,
    setCreateIssueModalOpen,
    setCreateEventModalOpen,
    setCreateMeetingModalOpen,
    setCreateApprovalModalOpen,
    setAgentDialogOpen,
  } = useAchilles();

  const [query, setQuery] = useState('');
  const isGuest = currentUser.orgRole === 'guest';

  const handleOpenChange = (open: boolean) => {
    setSearchOpen(open);
    if (open) setQuery('');
  };

  const closeAnd = (fn: () => void) => {
    fn();
    setSearchOpen(false);
  };

  const viewableProjects = useMemo(
    () =>
      projects.filter(
        (p) => p.status !== 'archived' && canViewProject(currentUser, p, teams)
      ),
    [projects, currentUser, teams]
  );

  const projectMap = useMemo(() => {
    const map = new Map<string, TaskProject>();
    for (const p of viewableProjects) {
      map.set(p.id, p);
    }
    return map;
  }, [viewableProjects]);

  const scopedProject = useMemo(
    () => (activeProjectScope ? projectMap.get(activeProjectScope) ?? null : null),
    [activeProjectScope, projectMap]
  );

  const viewableAgents = useMemo(
    () => agents.filter((a) => canViewAgent(currentUser, a, teams, projects)),
    [agents, currentUser, teams, projects]
  );

  const visibleChannels = useMemo(
    () =>
      channels.filter((c) => {
        if (!canViewChannel(currentUser, c)) return false;
        if (!c.agentDmId) return true;
        const ag = agents.find((a) => a.id === c.agentDmId);
        return Boolean(ag && canViewAgent(currentUser, ag, teams, projects));
      }),
    [channels, currentUser, agents, teams, projects]
  );

  const unreadEmails = useMemo(
    () => emails.filter((e) => canViewEmail(currentUser, e)).slice(0, 4),
    [emails, currentUser]
  );

  const guestCollaboratorIds = useMemo(
    () =>
      isGuest
        ? getCollaboratorIdsForGuest(currentUser, channels, projects, spaces, teams)
        : null,
    [isGuest, currentUser, channels, projects, spaces, teams]
  );

  const visibleCalendarEvents = useMemo(
    () =>
      calendarEvents.filter((e) => {
        if (getCalendarEventVisibility(currentUser, e, teams) !== 'full') return false;
        return e.attendeeIds.includes(currentUser.id) || isOrgAdmin(currentUser);
      }),
    [calendarEvents, currentUser, teams]
  );

  const visibleMeetings = useMemo(
    () => meetings.filter((m) => canViewMeeting(currentUser, m)),
    [meetings, currentUser]
  );

  const canCreateAgent = useMemo(
    () => getAllowedAgentVisibilities(currentUser, teams).length > 0,
    [currentUser, teams]
  );

  const quickActions: QuickAction[] = [
    {
      id: 'new-issue',
      label: 'New Issue',
      hint: 'Tasks',
      keywords: 'task ticket story bug issue',
      Icon: CheckSquare,
      iconClass: 'text-sky-600 dark:text-sky-400',
      run: () => {
        setActiveModule('tasks');
        setCreateIssueModalOpen(true);
      },
    },
    {
      id: 'new-event',
      label: 'New Event',
      hint: 'Calendar',
      keywords: 'event calendar schedule appointment',
      Icon: Calendar,
      iconClass: 'text-primary',
      run: () => {
        setActiveModule('calendar');
        setCreateEventModalOpen(true);
      },
    },
    ...(isGuest
      ? []
      : [
          {
            id: 'new-meeting',
            label: 'New Meeting',
            hint: 'Meetings',
            keywords: 'meeting video room call',
            Icon: Video,
            iconClass: 'text-emerald-600 dark:text-emerald-400',
            run: () => {
              setActiveModule('meetings');
              setCreateMeetingModalOpen(true);
            },
          },
          {
            id: 'new-request',
            label: 'New Request',
            hint: 'Approvals',
            keywords: 'request approval approve sign off',
            Icon: CheckCircle2,
            iconClass: 'text-amber-600 dark:text-amber-400',
            run: () => {
              setActiveModule('approvals');
              setCreateApprovalModalOpen(true);
            },
          },
        ]),
    ...(canCreateAgent
      ? [
          {
            id: 'new-agent',
            label: 'New Agent',
            hint: 'Agents',
            keywords: 'agent bot assistant',
            Icon: Bot,
            iconClass: 'text-primary',
            run: () => {
              setActiveModule('agents');
              setAgentDialogOpen(true);
            },
          },
        ]
      : []),
    {
      id: 'compose-email',
      label: 'Compose Email',
      hint: 'Mail',
      keywords: 'compose email mail message write',
      Icon: Mail,
      iconClass: 'text-sky-600 dark:text-sky-400',
      run: () => openComposeMail(),
    },
  ];

  const visibleApprovals = useMemo(
    () => approvals.filter((a) => canViewApproval(currentUser, a)),
    [approvals, currentUser]
  );

  const visibleAssets = useMemo(
    () => assets.filter((a) => canViewAsset(currentUser, a, spaces, teams)),
    [assets, currentUser, spaces, teams]
  );

  const orderedAssets = useMemo(() => {
    if (!scopedProject) return visibleAssets;
    const matches: typeof visibleAssets = [];
    const rest: typeof visibleAssets = [];
    for (const asset of visibleAssets) {
      if (asset.projectIds?.includes(scopedProject.id)) {
        matches.push(asset);
      } else {
        rest.push(asset);
      }
    }
    return [...matches, ...rest];
  }, [visibleAssets, scopedProject]);

  const orderedTasks = useMemo(() => {
    const viewable = tasks.filter((t) => {
      if (t.projectId) return projectMap.has(t.projectId);
      return (
        (t.status === 'triage' && currentUser.orgRole !== 'guest') ||
        t.assigneeId === currentUser.id ||
        t.reporterId === currentUser.id
      );
    });
    if (!scopedProject) return viewable;
    const matches: typeof viewable = [];
    const rest: typeof viewable = [];
    for (const task of viewable) {
      if (task.projectId === scopedProject.id) {
        matches.push(task);
      } else {
        rest.push(task);
      }
    }
    return [...matches, ...rest];
  }, [tasks, projectMap, scopedProject, currentUser.orgRole, currentUser.id]);

  return (
    <Dialog open={searchOpen} onOpenChange={handleOpenChange}>
      <DialogContent
        alignTop
        instant
        showCloseButton={false}
        className="max-w-2xl p-0 overflow-hidden shadow-xl"
      >
        <Command
          label="Global Workspace Command Palette"
          className="flex flex-col w-full bg-popover text-popover-foreground"
        >
          <div className="flex items-center gap-2.5 px-4 h-12 border-b border-border">
            <Search className="h-4 w-4 text-muted-foreground shrink-0" />
            <Command.Input
              autoFocus
              value={query}
              onValueChange={setQuery}
              placeholder="Search Agents, Docs, Base, Chat, Mail, Calendar, Meetings, Contacts, or Approvals..."
              className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
            {scopedProject && (
              <span className="hidden sm:inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary shrink-0">
                <span
                  className="h-1.5 w-1.5 rounded-full shrink-0"
                  style={{ backgroundColor: scopedProject.color }}
                />
                <span className="max-w-[110px] truncate">{scopedProject.name}</span>
              </span>
            )}
          </div>

          <Command.List className="max-h-[54vh] overflow-y-auto p-2 space-y-1.5">
            <Command.Empty className="py-10 text-center text-sm text-muted-foreground">
              No matching records found within your permissions.
            </Command.Empty>

            {query.trim() && (
              <Command.Group
                heading="Copilot AI"
                className="px-1 py-1 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
              >
                <Command.Item
                  value={`ask-copilot-${query}`}
                  onSelect={() =>
                    closeAnd(() => {
                      setCopilotOpen(true);
                      sendCopilotPrompt(query);
                    })
                  }
                  className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-left cursor-pointer transition-colors data-[selected=true]:bg-primary/10 data-[selected=true]:border-primary/35"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Sparkles className="h-4 w-4 text-primary shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-foreground truncate">
                        Ask Copilot: &ldquo;{query}&rdquo;
                      </p>
                      <p className="text-xs text-muted-foreground truncate">
                        {scopedProject
                          ? `Search within ${scopedProject.name} files and tasks`
                          : 'Search and summarize across your authorized workspace files'}
                      </p>
                    </div>
                  </div>
                  <kbd className="text-[11px] font-mono font-semibold text-muted-foreground shrink-0">
                    ⌘J
                  </kbd>
                </Command.Item>
              </Command.Group>
            )}

            <Command.Group
              heading="Quick Actions"
              className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
            >
              {quickActions.map((action) => (
                <Command.Item
                  key={action.id}
                  value={`quick action ${action.label} ${action.keywords}`}
                  onSelect={() => closeAnd(action.run)}
                  className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <action.Icon className={`h-4 w-4 shrink-0 ${action.iconClass}`} />
                    <p className="text-sm font-medium text-foreground truncate">{action.label}</p>
                  </div>
                  <span className="text-xs text-muted-foreground shrink-0">{action.hint}</span>
                </Command.Item>
              ))}
            </Command.Group>

            <Command.Group
              heading="Project Scope"
              className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
            >
              {scopedProject && (
                <Command.Item
                  value="clear project scope all projects"
                  onSelect={() => closeAnd(() => setActiveProjectScope(null))}
                  className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <X className="h-4 w-4 text-muted-foreground shrink-0" />
                    <p className="text-sm font-medium text-foreground truncate">
                      Clear project scope (All Projects)
                    </p>
                  </div>
                  <span className="text-xs text-muted-foreground shrink-0">Reset</span>
                </Command.Item>
              )}
              {viewableProjects.map((p) => {
                const isActive = scopedProject?.id === p.id;
                return (
                  <Command.Item
                    key={p.id}
                    value={`scope project ${p.key} ${p.name}`}
                    onSelect={() => closeAnd(() => setActiveProjectScope(p.id))}
                    className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-1.5 py-0.5 text-[11px] font-mono font-semibold text-foreground shrink-0">
                        <span
                          className="h-1.5 w-1.5 rounded-full shrink-0"
                          style={{ backgroundColor: p.color }}
                        />
                        <span>{p.key}</span>
                      </span>
                      <p className="text-sm font-medium text-foreground truncate">{p.name}</p>
                    </div>
                    {isActive && (
                      <span className="rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary shrink-0">
                        Active
                      </span>
                    )}
                  </Command.Item>
                );
              })}
            </Command.Group>

            {viewableAgents.length > 0 && (
              <Command.Group
                heading="Agents"
                className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
              >
                {viewableAgents.map((ag) => (
                  <Command.Item
                    key={ag.id}
                    value={`agent ${ag.name} @${ag.handle} ${ag.tagline} ${ag.visibility}`}
                    onSelect={() => closeAnd(() => openAgent(ag.id))}
                    className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <AgentAvatar icon={ag.icon} tone={ag.accentTone} size="xs" />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <p className="text-sm font-medium text-foreground truncate">{ag.name}</p>
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground shrink-0">
                            @{ag.handle}
                          </span>
                        </div>
                        <p className="text-xs text-muted-foreground truncate">{ag.tagline}</p>
                      </div>
                    </div>
                    <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground shrink-0">
                      <Bot className="h-3 w-3 text-primary" />
                      <span>{ag.status === 'published' ? ag.visibility : ag.status}</span>
                    </span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            <Command.Group
              heading="Workspace Assets"
              className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
            >
              {orderedAssets.map((a) => {
                const linkedProjects = (a.projectIds ?? [])
                  .map((id) => projectMap.get(id))
                  .filter((p): p is TaskProject => Boolean(p));
                return (
                  <Command.Item
                    key={a.id}
                    value={`${a.title} ${a.type} ${a.folder} ${linkedProjects
                      .map((p) => `${p.key} ${p.name}`)
                      .join(' ')}`}
                    onSelect={() => closeAnd(() => openWorkspaceAsset(a.id))}
                    className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <AssetIcon type={a.type} size="sm" />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <p className="text-sm font-medium text-foreground truncate">{a.title}</p>
                          {linkedProjects.slice(0, 2).map((proj) => (
                            <span
                              key={proj.id}
                              className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-mono font-semibold shrink-0 ${
                                scopedProject?.id === proj.id
                                  ? 'border-primary/35 bg-primary/10 text-primary'
                                  : 'border-border bg-muted/60 text-muted-foreground'
                              }`}
                            >
                              <span
                                className="h-1.5 w-1.5 rounded-full shrink-0"
                                style={{ backgroundColor: proj.color }}
                              />
                              <span>{proj.key}</span>
                            </span>
                          ))}
                        </div>
                        <p className="text-xs text-muted-foreground truncate">
                          {a.type.toUpperCase()} · {a.folder}
                        </p>
                      </div>
                    </div>
                    <span className="shrink-0 text-xs font-mono text-muted-foreground tabular-nums">
                      {a.updatedAt}
                    </span>
                  </Command.Item>
                );
              })}
            </Command.Group>

            <Command.Group
              heading="Chats & Groups"
              className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
            >
              {visibleChannels.map((c) => {
                const unreadCount = getChannelUnreadCount(c, currentUser.id);
                const dmAgent = c.agentDmId ? agents.find((a) => a.id === c.agentDmId) ?? null : null;
                const peerId = !dmAgent && c.kind === 'dm' ? getDmPartnerId(c, currentUser.id) : null;
                const peer = peerId ? getUserById(peerId) : null;
                const displayName =
                  c.kind === 'channel'
                    ? c.name
                    : dmAgent
                      ? dmAgent.name
                      : peer?.name ?? c.name;
                return (
                  <Command.Item
                    key={c.id}
                    value={`chat ${displayName} ${c.name} ${c.description}`}
                    onSelect={() => closeAnd(() => navigateToEntity('chat', c.id))}
                    className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      {dmAgent ? (
                        <AgentAvatar icon={dmAgent.icon} tone={dmAgent.accentTone} size="xs" />
                      ) : peer ? (
                        <UserAvatar user={peer} size="xs" showPresence />
                      ) : (
                        <GroupAvatar name={c.name} id={c.id} isPrivate={c.private} size="xs" />
                      )}
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-foreground truncate">{displayName}</p>
                        <p className="text-xs text-muted-foreground truncate">{c.description}</p>
                      </div>
                    </div>
                    {unreadCount > 0 && (
                      <span className="rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-semibold text-primary-foreground tabular-nums">
                        {unreadCount}
                      </span>
                    )}
                  </Command.Item>
                );
              })}
            </Command.Group>

            <Command.Group
              heading="Mail"
              className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
            >
              {unreadEmails.map((em) => (
                <Command.Item
                  key={em.id}
                  value={`mail ${em.subject} ${em.fromName} ${em.fromEmail}`}
                  onSelect={() => closeAnd(() => navigateToEntity('mail', em.id))}
                  className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Mail className="h-4 w-4 text-primary shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">{em.subject}</p>
                      <p className="text-xs text-muted-foreground truncate">
                        {em.fromName} &lt;{em.fromEmail}&gt;
                      </p>
                    </div>
                  </div>
                  <span className="shrink-0 text-xs font-mono text-muted-foreground tabular-nums">
                    {em.timestamp}
                  </span>
                </Command.Item>
              ))}
            </Command.Group>

            <Command.Group
              heading="Contacts"
              className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
            >
              {users
                .filter((u) => {
                  if (u.id === currentUser.id) return false;
                  if (guestCollaboratorIds) return guestCollaboratorIds.has(u.id);
                  return true;
                })
                .map((u) => (
                  <Command.Item
                    key={u.id}
                    value={`contact ${u.name} ${u.role} ${u.departmentName} ${u.email}`}
                    onSelect={() => closeAnd(() => openDmWithUser(u.id))}
                    className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <User className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-foreground truncate">{u.name}</p>
                        <p className="text-xs text-muted-foreground truncate">
                          {u.role} · {u.departmentName}
                        </p>
                      </div>
                    </div>
                    <span className="text-xs text-muted-foreground">DM in Chat</span>
                  </Command.Item>
                ))}
            </Command.Group>

            <Command.Group
              heading="Approvals & Tasks"
              className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
            >
              {visibleApprovals.map((ap) => (
                <Command.Item
                  key={ap.id}
                  value={`approval ${ap.code} ${ap.title} ${ap.category}`}
                  onSelect={() => closeAnd(() => navigateToEntity('approvals', ap.id))}
                  className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <CheckCircle2 className="h-4 w-4 text-amber-500 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">
                        {ap.code} — {ap.title}
                      </p>
                      <p className="text-xs text-muted-foreground truncate">
                        {ap.status.toUpperCase()} · {ap.category}
                      </p>
                    </div>
                  </div>
                </Command.Item>
              ))}

              {orderedTasks.slice(0, 6).map((t) => {
                const taskProj = t.projectId ? projectMap.get(t.projectId) : undefined;
                return (
                  <Command.Item
                    key={t.id}
                    value={`task ${t.title} ${t.sourceLabel} ${
                      taskProj ? `${taskProj.key} ${taskProj.name}` : ''
                    }`}
                    onSelect={() => closeAnd(() => navigateToEntity('tasks', t.id))}
                    className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <CheckSquare className="h-4 w-4 text-primary shrink-0" />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <p className="text-sm font-medium text-foreground truncate">{t.title}</p>
                          {taskProj && (
                            <span
                              className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-mono font-semibold shrink-0 ${
                                scopedProject?.id === taskProj.id
                                  ? 'border-primary/35 bg-primary/10 text-primary'
                                  : 'border-border bg-muted/60 text-muted-foreground'
                              }`}
                            >
                              <span
                                className="h-1.5 w-1.5 rounded-full shrink-0"
                                style={{ backgroundColor: taskProj.color }}
                              />
                              <span>{taskProj.key}</span>
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground truncate">
                          {t.sourceLabel} · {formatTaskDueDate(t.dueDate, { completed: t.completed, status: t.status, includeOverduePrefix: true })}
                        </p>
                      </div>
                    </div>
                  </Command.Item>
                );
              })}
            </Command.Group>

            {visibleCalendarEvents.length > 0 && (
              <Command.Group
                heading="Calendar Events"
                className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
              >
                {visibleCalendarEvents.slice(0, 6).map((ev) => (
                  <Command.Item
                    key={ev.id}
                    value={`calendar event ${ev.title} ${ev.location ?? ''}`}
                    onSelect={() =>
                      closeAnd(() => {
                        setCalendarSelectedDate(ev.date);
                        setActiveModule('calendar');
                      })
                    }
                    className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <Calendar className="h-4 w-4 text-primary shrink-0" />
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-foreground truncate">{ev.title}</p>
                        {ev.location && (
                          <p className="text-xs text-muted-foreground truncate">{ev.location}</p>
                        )}
                      </div>
                    </div>
                    <span className="shrink-0 text-xs font-mono text-muted-foreground tabular-nums">
                      {formatShortDate(ev.date)} · {formatHour(ev.startHour)}
                    </span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            {visibleMeetings.length > 0 && (
              <Command.Group
                heading="Meetings"
                className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
              >
                {visibleMeetings.slice(0, 6).map((m) => (
                  <Command.Item
                    key={m.id}
                    value={`meeting ${m.title} ${m.status} ${m.executiveSummary}`}
                    onSelect={() => closeAnd(() => navigateToEntity('meetings', m.id))}
                    className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <Video className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-foreground truncate">{m.title}</p>
                        <p className="text-xs text-muted-foreground truncate">
                          {m.status} · {m.timeLabel}
                        </p>
                      </div>
                    </div>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            <Command.Group
              heading="Requirements & Architecture"
              className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
            >
              <Command.Item
                value="requirements.md product requirements prd document wave 1-5"
                onSelect={() => closeAnd(() => openDocsSection('requirements'))}
                className="flex items-center gap-2.5 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
              >
                <BookOpen className="h-4 w-4 text-primary shrink-0" />
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground truncate">
                    Open Product Requirements (REQUIREMENTS.md)
                  </p>
                  <p className="text-xs text-muted-foreground truncate">
                    Full Bahasa Indonesia specification &amp; Wave 1–5 roadmap
                  </p>
                </div>
              </Command.Item>
              <Command.Item
                value="architecture.md system architecture rust monorepo"
                onSelect={() => closeAnd(() => openDocsSection('architecture'))}
                className="flex items-center gap-2.5 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
              >
                <BookOpen className="h-4 w-4 text-primary shrink-0" />
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground truncate">
                    Open System Architecture &amp; Monorepo (ARCHITECTURE.md)
                  </p>
                  <p className="text-xs text-muted-foreground truncate">
                    Rust Modular Monolith, Mermaid diagrams &amp; ADR summary
                  </p>
                </div>
              </Command.Item>
            </Command.Group>
          </Command.List>

          <div className="px-4 py-2.5 border-t border-border bg-muted/40 flex items-center justify-between text-xs text-muted-foreground">
            <span>↑↓ Navigate · ↵ Open · Workspace Search</span>
            <kbd className="font-mono text-[11px]">ESC</kbd>
          </div>
        </Command>
      </DialogContent>
    </Dialog>
  );
};
