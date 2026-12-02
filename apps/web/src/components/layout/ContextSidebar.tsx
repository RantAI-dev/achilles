import React, { useEffect, useMemo, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import NumberFlow from '@number-flow/react';
import {
  Activity,
  Archive,
  Bot,
  Building2,
  CheckCircle2,
  ChevronRight,
  Clock,
  Cpu,
  Database,
  FileEdit,
  FileSearch,
  Flag,
  FolderClosed,
  Globe,
  HardDrive,
  Inbox,
  KeyRound,
  Lock,
  MessageSquarePlus,
  Plus,
  Send,
  Settings,
  ShieldAlert,
  Star,
  Table2,
  Users,
  UsersRound,
  Video,
  XCircle,
} from 'lucide-react';
import { useAchilles, type ChatFilter } from '../../store/AchillesContext';
import type { CalendarLayer, CompanyHoliday, DriveSection, MailFolder } from '../../types/achilles';
import { CreateSpaceDialog } from '../overlays/CreateSpaceDialog';
import { AgentAvatar } from '../ui/AgentAvatar';
import { Button, buttonVariants } from '../ui/button';
import { Calendar } from '../ui/calendar';
import { GroupAvatar } from '../ui/GroupAvatar';
import { SearchInput } from '../ui/SearchInput';
import { SegmentedControl } from '../ui/SegmentedControl';
import { Select, type SelectOption } from '../ui/select';
import { SpaceIcon } from '../ui/SpaceIcon';
import { Switch } from '../ui/switch';
import { Tooltip } from '../ui/tooltip';
import { UserAvatar } from '../ui/UserAvatar';
import {
  canCreateSpace,
  canEditAsset,
  canManageProject,
  canViewAgent,
  canViewApproval,
  canViewAsset,
  canViewChannel,
  canViewEmail,
  canViewMeeting,
  canViewProject,
  canViewSpace,
  getAllowedAgentVisibilities,
  getCalendarEventVisibility,
  getChannelUnreadCount,
  getDmPartnerId,
  isApprovalPendingForUser,
  isOrgAdmin,
  isTeamMember,
} from '../../lib/permissions';
import { getTaskDateBucket } from '../../lib/taskDates';
import {
  formatHour,
  formatMonthYear,
  formatShortDate,
  formatWorkingDaysLabel,
  getWeekDates,
  parseIsoDate,
  toIsoDate,
} from '../../lib/schedule';

type SecondaryTimezone = 'SGT (UTC+8)' | 'UTC (UTC+0)' | 'PST (UTC-8)';

const SECONDARY_TIMEZONE_OPTIONS: SelectOption<SecondaryTimezone>[] = [
  { value: 'SGT (UTC+8)', label: 'SGT (UTC+8)' },
  { value: 'UTC (UTC+0)', label: 'UTC (UTC+0)' },
  { value: 'PST (UTC-8)', label: 'PST (UTC-8)' },
];

const SidebarSectionAddButton: React.FC<{
  tooltip: string;
  ariaLabel?: string;
  onClick: () => void;
}> = ({ tooltip, ariaLabel, onClick }) => (
  <Tooltip content={tooltip}>
    <button
      type="button"
      onClick={onClick}
      aria-label={ariaLabel ?? tooltip}
      className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-sidebar-accent transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer shrink-0"
    >
      <Plus className="h-3.5 w-3.5" />
    </button>
  </Tooltip>
);

export const ContextSidebar: React.FC = () => {
  const {
    activeModule,
    sidebarOpen,
    // Chat
    channels,
    activeChannelId,
    setActiveChannelId,
    messages,
    chatFilter,
    setChatFilter,
    openCreateGroupModal,
    openStartDmModal,
    getUserById,
    // Mail
    emails,
    mailFolder,
    setMailFolder,
    openDocsSection,
    // Calendar
    calendarLayers,
    toggleCalendarLayer,
    secondaryTimezone,
    setSecondaryTimezone,
    calendarEvents,
    calendarSelectedDate,
    setCalendarSelectedDate,
    calendarViewMode,
    calendarShowNonWorkingDays,
    setCalendarShowNonWorkingDays,
    setActiveModule,
    // Meetings
    meetings,
    activeMeetingId,
    setActiveMeetingId,
    setCreateMeetingModalOpen,
    // Workspace & Spaces
    assets,
    spaces,
    spaceCreationPolicy,
    selectedSpaceId,
    setSelectedSpaceId,
    activeAssetId,
    driveSection,
    setDriveSection,
    setActiveAssetId,
    // Base contextual tables
    baseRecords,
    baseAccounts,
    baseMilestones,
    baseCustomTables,
    activeBaseTableId,
    setActiveBaseTableId,
    activeBaseViewMode,
    setActiveBaseViewMode,
    addBaseCustomTable,
    // Tasks & Teams
    organization,
    currentUser,
    teams,
    tasks,
    projects,
    taskScope,
    setTaskScope,
    activeProjectId,
    setActiveProjectId,
    activeProjectScope,
    openCreateProjectDialog,
    openEditProjectDialog,
    setSelectedTaskId,
    tasksFilter,
    setTasksFilter,
    // Approvals
    approvalsFilter,
    setApprovalsFilter,
    approvals,
    // Contacts
    contactsTab,
    setContactsTab,
    departments,
    selectedDepartmentId,
    setSelectedDepartmentId,
    // Admin
    adminTab,
    setAdminTab,
    // Agents
    agents,
    activeAgentId,
    activeAgentsView,
    openAgent,
    openAgentsDirectory,
    openOrCreateAgentDm,
    setAgentDialogOpen,
    // Global
    openWorkspaceAsset,
  } = useAchilles();

  const [chatSearch, setChatSearch] = useState('');
  const [projectTeamFilter, setProjectTeamFilter] = useState<string>('all');
  const [createSpaceOpen, setCreateSpaceOpen] = useState(false);
  const [baseTableSearch, setBaseTableSearch] = useState('');
  const [addingBaseTable, setAddingBaseTable] = useState(false);
  const [newBaseTableName, setNewBaseTableName] = useState('');

  // Calendar mini-month: browse months independently, re-sync when the selected month changes.
  const [miniMonthDate, setMiniMonthDate] = useState<Date>(() => parseIsoDate(calendarSelectedDate));
  const selectedYearMonth = calendarSelectedDate.slice(0, 7);
  useEffect(() => {
    setMiniMonthDate((prev) =>
      toIsoDate(prev).slice(0, 7) === selectedYearMonth ? prev : parseIsoDate(calendarSelectedDate)
    );
  }, [selectedYearMonth, calendarSelectedDate]);

  const calSettings = organization.calendarSettings;
  const weekStartsOn = calSettings.weekStartsOn;
  const workingDays = calSettings.workingDays;
  const miniMonthIso = toIsoDate(miniMonthDate).slice(0, 7);

  const activeWeekDates = useMemo(
    () => getWeekDates(calendarSelectedDate, weekStartsOn),
    [calendarSelectedDate, weekStartsOn]
  );

  const holidayByDate = useMemo(() => {
    const map = new Map<string, CompanyHoliday>();
    calSettings.holidays.forEach((h) => map.set(h.date, h));
    return map;
  }, [calSettings.holidays]);

  const monthHolidays = useMemo(
    () =>
      calSettings.holidays
        .filter((h) => h.date.startsWith(miniMonthIso))
        .sort((a, b) => a.date.localeCompare(b.date)),
    [calSettings.holidays, miniMonthIso]
  );

  const eventDates = useMemo(() => {
    const dates = new Set<string>();
    calendarEvents.forEach((ev) => {
      const visibility = getCalendarEventVisibility(currentUser, ev, teams);
      if (visibility === 'hidden') return;
      const visible = visibility === 'busy' ? calendarLayers.team : calendarLayers[ev.layer];
      if (visible) dates.add(ev.date);
    });
    return dates;
  }, [calendarEvents, currentUser, teams, calendarLayers]);

  const visibleSpaces = useMemo(
    () => spaces.filter((s) => canViewSpace(currentUser, s, teams)),
    [spaces, currentUser, teams]
  );

  const canCreateSpaceHere = useMemo(
    () => canCreateSpace(currentUser, teams, spaceCreationPolicy),
    [currentUser, teams, spaceCreationPolicy]
  );

  const activeBaseAsset = useMemo(
    () =>
      activeAssetId
        ? assets.find((a) => a.id === activeAssetId && a.type === 'base') ?? null
        : null,
    [activeAssetId, assets]
  );

  const viewableAgents = useMemo(
    () => agents.filter((a) => canViewAgent(currentUser, a, teams, projects)),
    [agents, currentUser, teams, projects]
  );

  const viewablePublishedAgents = useMemo(
    () => viewableAgents.filter((a) => a.status === 'published'),
    [viewableAgents]
  );

  const canCreateAgentHere = useMemo(
    () => getAllowedAgentVisibilities(currentUser, teams).length > 0,
    [currentUser, teams]
  );

  const filteredConversations = useMemo(() => {
    const q = chatSearch.trim().toLowerCase();
    return channels
      .filter((ch) => {
        if (ch.agentDmId) return false;
        if (!canViewChannel(currentUser, ch)) return false;
        if (chatFilter === 'unread' && getChannelUnreadCount(ch, currentUser.id) === 0) return false;
        if (chatFilter === 'groups' && ch.kind !== 'channel') return false;
        if (chatFilter === 'dms' && ch.kind !== 'dm') return false;
        if (q) {
          const peerId = ch.kind === 'dm' ? getDmPartnerId(ch, currentUser.id) : null;
          const peerName = peerId ? getUserById(peerId).name.toLowerCase() : '';
          const matchName = ch.name.toLowerCase().includes(q) || peerName.includes(q);
          const matchDesc = ch.description.toLowerCase().includes(q);
          return matchName || matchDesc;
        }
        return true;
      })
      .map((ch) => {
        const chMessages = messages.filter((m) => m.channelId === ch.id);
        const lastMsg = chMessages[chMessages.length - 1];
        return { channel: ch, lastMsg };
      });
  }, [channels, messages, chatFilter, chatSearch, currentUser, getUserById]);

  const sidebarAgents = useMemo(() => {
    if (chatFilter === 'groups') return [];
    const q = chatSearch.trim().toLowerCase();
    return viewablePublishedAgents
      .map((ag) => {
        const dmChannel =
          channels.find(
            (c) =>
              c.kind === 'dm' &&
              c.agentDmId === ag.id &&
              c.memberIds.includes(currentUser.id)
          ) ?? null;
        const chMessages = dmChannel
          ? messages.filter((m) => m.channelId === dmChannel.id)
          : [];
        const lastMsg = chMessages[chMessages.length - 1];
        const unreadCount = dmChannel
          ? getChannelUnreadCount(dmChannel, currentUser.id)
          : 0;
        return { agent: ag, dmChannel, lastMsg, unreadCount };
      })
      .filter(({ agent, lastMsg, unreadCount }) => {
        if (chatFilter === 'unread' && unreadCount === 0) return false;
        if (q) {
          const matchName =
            agent.name.toLowerCase().includes(q) ||
            agent.handle.toLowerCase().includes(q) ||
            agent.tagline.toLowerCase().includes(q);
          const matchMsg = lastMsg?.content.toLowerCase().includes(q) ?? false;
          return matchName || matchMsg;
        }
        return true;
      });
  }, [viewablePublishedAgents, channels, messages, currentUser.id, chatFilter, chatSearch]);

  if (!sidebarOpen || activeModule === 'home') return null;

  const userEmails = emails.filter((e) => canViewEmail(currentUser, e));
  const mailCounts: Record<MailFolder, number> = {
    inbox: userEmails.filter((e) => e.folder === 'inbox' && e.unread).length,
    starred: userEmails.filter((e) => e.starred).length,
    sent: userEmails.filter((e) => e.folder === 'sent').length,
    drafts: userEmails.filter((e) => e.folder === 'drafts').length,
    archive: userEmails.filter((e) => e.folder === 'archive').length,
  };

  return (
    <aside className="w-[264px] shrink-0 border-r border-sidebar-border bg-sidebar flex flex-col overflow-hidden">
      {/* LARK MESSENGER CHAT SIDEBAR */}
      {activeModule === 'chat' && (
        <div className="flex flex-col h-full overflow-hidden">
          <div className="h-14 px-4 border-b border-sidebar-border flex items-center justify-between shrink-0">
            <h2 className="text-base font-semibold text-foreground">Messenger</h2>
            <Menu.Root>
              <Tooltip content="New Conversation">
                <Menu.Trigger
                  aria-label="New Conversation"
                  className={buttonVariants({ variant: 'outline', size: 'iconSm' })}
                >
                  <Plus className="h-4 w-4" />
                </Menu.Trigger>
              </Tooltip>
              <Menu.Portal>
                <Menu.Positioner sideOffset={6} align="end" className="z-50">
                  <Menu.Popup className="w-52 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                    {currentUser.orgRole !== 'guest' && (
                      <Menu.Item
                        onClick={() => openCreateGroupModal([])}
                        className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                      >
                        <UsersRound className="h-4 w-4 text-primary" />
                        <span>New Group Chat</span>
                      </Menu.Item>
                    )}
                    <Menu.Item
                      onClick={() => openStartDmModal()}
                      className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                    >
                      <MessageSquarePlus className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                      <span>New Direct Message</span>
                    </Menu.Item>
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
          </div>

          <div className="p-3 pb-2.5 border-b border-sidebar-border space-y-2.5 shrink-0">
            <SearchInput
              size="sm"
              value={chatSearch}
              onChange={setChatSearch}
              placeholder="Search conversations..."
            />

            <SegmentedControl<ChatFilter>
              size="sm"
              fullWidth
              value={chatFilter}
              onValueChange={setChatFilter}
              ariaLabel="Filter conversations"
              options={[
                { value: 'all', label: 'All' },
                { value: 'unread', label: 'Unread' },
                { value: 'groups', label: 'Groups' },
                { value: 'dms', label: 'DMs' },
              ]}
            />
          </div>

          {/* Unified Lark Conversation List + Agents Quick-DM */}
          <div className="flex-1 overflow-y-auto p-2.5 pb-20 space-y-0.5">
            {filteredConversations.length === 0 && sidebarAgents.length === 0 ? (
              <div className="py-8 px-3 text-center text-sm text-muted-foreground">
                No conversations match this filter.
              </div>
            ) : (
              <>
                {filteredConversations.map(({ channel: ch, lastMsg }) => {
                  const active = activeChannelId === ch.id;
                  const unreadCount = getChannelUnreadCount(ch, currentUser.id);
                  const peerId = ch.kind === 'dm' ? getDmPartnerId(ch, currentUser.id) : null;
                  const peer = peerId ? getUserById(peerId) : null;
                  const cleanContent = lastMsg ? lastMsg.content.replace(/\*\*/g, '') : '';
                  const snippet = lastMsg
                    ? lastMsg.isSystem
                      ? cleanContent
                      : lastMsg.senderAgentId
                        ? `@${agents.find((a) => a.id === lastMsg.senderAgentId)?.handle ?? 'agent'}: ${cleanContent}`
                        : `${ch.kind === 'channel' ? `${getUserById(lastMsg.senderId).name.split(' ')[0]}: ` : ''}${cleanContent}`
                    : ch.description;

                  return (
                    <button
                      key={ch.id}
                      type="button"
                      onClick={() => setActiveChannelId(ch.id)}
                      className={`w-full flex items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                        active
                          ? 'bg-primary/10 text-foreground'
                          : 'hover:bg-sidebar-accent text-foreground'
                      }`}
                    >
                      {peer ? (
                        <UserAvatar user={peer} size="sm" showPresence />
                      ) : (
                        <GroupAvatar
                          name={ch.name}
                          id={ch.id}
                          isPrivate={ch.private}
                          size="sm"
                          active={active}
                        />
                      )}

                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-1.5">
                          <span
                            className={`text-sm truncate ${
                              active || unreadCount > 0 ? 'font-semibold text-foreground' : 'font-medium text-foreground'
                            }`}
                          >
                            {ch.kind === 'channel' ? ch.name : peer?.name ?? ch.name}
                          </span>
                          <span className="text-xs font-mono text-muted-foreground tabular-nums shrink-0">
                            {lastMsg?.timestamp ?? ''}
                          </span>
                        </div>

                        <div className="flex items-center justify-between gap-1.5 mt-0.5">
                          <p className="text-xs text-muted-foreground truncate">{snippet}</p>
                          {unreadCount > 0 && (
                            <span className="shrink-0 min-w-4 h-4 px-1 rounded-full bg-primary text-[10px] font-semibold text-primary-foreground tabular-nums inline-flex items-center justify-center">
                              {unreadCount}
                            </span>
                          )}
                        </div>
                      </div>
                    </button>
                  );
                })}

                {/* Quick-DM Agents Section */}
                {sidebarAgents.length > 0 && (
                  <div
                    className={`${
                      filteredConversations.length > 0 ? 'pt-3 mt-2 border-t border-sidebar-border/80' : ''
                    } space-y-1`}
                  >
                    <div className="px-2.5 py-1 flex items-center justify-between">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                        Agents
                      </span>
                      <button
                        type="button"
                        onClick={() => openAgentsDirectory('directory')}
                        className="text-[11px] font-medium text-primary hover:underline cursor-pointer"
                      >
                        Directory
                      </button>
                    </div>
                    {sidebarAgents.map(({ agent: ag, dmChannel, lastMsg, unreadCount }) => {
                      const active = Boolean(dmChannel && activeChannelId === dmChannel.id);
                      const previewText = lastMsg
                        ? lastMsg.content.replace(/\*\*/g, '')
                        : `@${ag.handle}`;
                      return (
                        <button
                          key={ag.id}
                          type="button"
                          onClick={() => openOrCreateAgentDm(ag.id)}
                          className={`w-full flex items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                            active
                              ? 'bg-primary/10 text-foreground'
                              : 'hover:bg-sidebar-accent text-foreground'
                          }`}
                        >
                          <AgentAvatar icon={ag.icon} tone={ag.accentTone} size="xs" />
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center justify-between gap-1.5">
                              <span
                                className={`text-xs truncate ${
                                  active || unreadCount > 0
                                    ? 'font-semibold text-foreground'
                                    : 'font-medium text-foreground'
                                }`}
                              >
                                {ag.name}
                              </span>
                              {lastMsg ? (
                                <span className="text-[10px] font-mono text-muted-foreground tabular-nums shrink-0">
                                  {lastMsg.timestamp}
                                </span>
                              ) : (
                                <span className="rounded border border-border bg-background px-1 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-muted-foreground shrink-0">
                                  AI
                                </span>
                              )}
                            </div>
                            <div className="flex items-center justify-between gap-1.5 mt-0.5">
                              <p className="text-[11px] text-muted-foreground truncate">
                                {previewText}
                              </p>
                              {unreadCount > 0 && (
                                <span className="shrink-0 min-w-4 h-4 px-1 rounded-full bg-primary text-[10px] font-semibold text-primary-foreground tabular-nums inline-flex items-center justify-center">
                                  {unreadCount}
                                </span>
                              )}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* MAIL SIDEBAR */}
      {activeModule === 'mail' && (
        <div className="flex flex-col h-full overflow-hidden">
          <div className="h-14 px-4 border-b border-sidebar-border flex items-center justify-between gap-2 shrink-0">
            <h2 className="text-base font-semibold text-foreground shrink-0">Mail</h2>
            <span className="text-xs text-muted-foreground truncate" title={currentUser.email}>
              {currentUser.email}
            </span>
          </div>

          <div className="flex-1 flex flex-col p-3 pb-20 overflow-y-auto">
            <p className="px-3 mb-1.5 text-xs font-medium text-muted-foreground">
              Folders
            </p>
            <div className="space-y-0.5 mb-5">
              {(
                [
                  { id: 'inbox', label: 'Inbox', Icon: Inbox },
                  { id: 'starred', label: 'Starred', Icon: Star },
                  { id: 'sent', label: 'Sent', Icon: Send },
                  { id: 'drafts', label: 'Drafts', Icon: FileEdit },
                  { id: 'archive', label: 'Archive', Icon: Archive },
                ] as { id: MailFolder; label: string; Icon: React.FC<{ className?: string }> }[]
              ).map(({ id, label, Icon }) => {
                const active = mailFolder === id;
                const count = mailCounts[id];
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setMailFolder(id)}
                    className={`w-full h-9 flex items-center justify-between rounded-md px-3 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                      active
                        ? 'bg-primary/10 text-primary font-semibold'
                        : 'text-foreground hover:bg-sidebar-accent'
                    }`}
                  >
                    <span className="flex items-center gap-2.5">
                      <Icon className="h-4 w-4 opacity-80" />
                      <span>{label}</span>
                    </span>
                    {count > 0 && (
                      <span
                        className={`text-xs font-mono tabular-nums ${
                          id === 'inbox'
                            ? 'rounded-full bg-primary text-primary-foreground px-1.5 py-0.5 text-[10px] font-semibold'
                            : 'text-muted-foreground'
                        }`}
                      >
                        <NumberFlow value={count} />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="mt-auto pt-3 border-t border-sidebar-border px-2 flex items-center justify-between text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 truncate">
                <span className="h-2 w-2 rounded-full bg-emerald-500 shrink-0" />
                <span className="truncate">Connected: {organization.domain}</span>
              </span>
              <button
                type="button"
                onClick={() => openDocsSection('requirements', 'Email')}
                className="text-muted-foreground hover:text-foreground hover:underline shrink-0 cursor-pointer"
              >
                Spec
              </button>
            </div>
          </div>
        </div>
      )}

      {/* CALENDAR SIDEBAR */}
      {activeModule === 'calendar' && (
        <div className="flex flex-col h-full overflow-hidden">
          <div className="h-14 px-4 border-b border-sidebar-border flex items-center justify-between shrink-0">
            <h2 className="text-base font-semibold text-foreground">Calendar</h2>
            <span className="text-xs text-muted-foreground tabular-nums">
              {formatShortDate(calendarSelectedDate)}
            </span>
          </div>

          <div className="flex-1 min-h-0 p-3 pb-16 overflow-y-auto space-y-4">
            <div className="rounded-lg border border-border bg-card p-2.5 shadow-2xs">
              <Calendar
                mode="single"
                compact
                selected={parseIsoDate(calendarSelectedDate)}
                month={miniMonthDate}
                onMonthChange={setMiniMonthDate}
                weekStartsOn={weekStartsOn}
                holidayByDate={holidayByDate}
                eventDates={eventDates}
                workingDays={workingDays}
                dimNonWorkingDays={!calendarShowNonWorkingDays}
                activeWeekDates={calendarViewMode === 'week' ? activeWeekDates : undefined}
                onSelect={(next) => {
                  if (next) setCalendarSelectedDate(toIsoDate(next));
                }}
              />
            </div>

            <section className="space-y-1.5">
              <p className="px-3 text-xs font-medium text-muted-foreground">Calendar Layers</p>
              <div className="space-y-0.5">
                {(() => {
                  const firstName = currentUser.name.split(' ')[0];
                  const isGuest = currentUser.orgRole === 'guest';
                  const primaryTeam = teams.find((t) => isTeamMember(currentUser.id, t));
                  const layerItems: { id: CalendarLayer; label: string; dot: string }[] = [
                    { id: 'personal', label: `Personal (${firstName})`, dot: 'bg-emerald-500' },
                    {
                      id: 'team',
                      label: isGuest
                        ? 'Shared Syncs'
                        : primaryTeam
                          ? `Team (${primaryTeam.name})`
                          : 'Team Syncs',
                      dot: 'bg-blue-500',
                    },
                  ];
                  if (!isGuest) {
                    layerItems.push({ id: 'rooms', label: 'Meeting Rooms', dot: 'bg-amber-500' });
                  }
                  return layerItems;
                })().map((layer) => (
                  <label
                    key={layer.id}
                    className="h-8 flex items-center gap-2.5 rounded-md px-3 text-sm text-foreground hover:bg-sidebar-accent cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={calendarLayers[layer.id]}
                      onChange={() => toggleCalendarLayer(layer.id)}
                      className="h-4 w-4 rounded border-input accent-primary cursor-pointer"
                    />
                    <span className={`h-2 w-2 rounded-full shrink-0 ${layer.dot}`} />
                    <span className="truncate">{layer.label}</span>
                  </label>
                ))}
                <div className="h-8 flex items-center justify-between gap-2.5 rounded-md px-3 text-sm text-foreground">
                  <span className="truncate">Show non-working days</span>
                  <Switch
                    checked={calendarShowNonWorkingDays}
                    onCheckedChange={setCalendarShowNonWorkingDays}
                    aria-label="Show non-working days"
                  />
                </div>
              </div>
            </section>

            <section className="space-y-1.5">
              <p className="px-3 text-xs font-medium text-muted-foreground">Secondary Timezone</p>
              <Select
                value={secondaryTimezone}
                onValueChange={setSecondaryTimezone}
                options={SECONDARY_TIMEZONE_OPTIONS}
                size="sm"
                className="w-full"
                aria-label="Secondary timezone"
              />
            </section>

            <div className="rounded-lg border border-border bg-card p-2.5 shadow-2xs">
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <p className="text-xs font-medium text-muted-foreground">Company Schedule</p>
                {isOrgAdmin(currentUser) && (
                  <button
                    type="button"
                    onClick={() => {
                      setAdminTab('teams');
                      setActiveModule('admin');
                    }}
                    className="text-xs font-medium text-primary hover:underline cursor-pointer"
                  >
                    Configure in Admin →
                  </button>
                )}
              </div>
              <p className="text-sm font-semibold text-foreground truncate">{organization.name}</p>
              <dl className="mt-2 space-y-1.5 text-xs">
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-muted-foreground">Working days</dt>
                  <dd className="text-right font-medium text-foreground">
                    {formatWorkingDaysLabel(workingDays)}
                  </dd>
                </div>
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-muted-foreground">Work hours</dt>
                  <dd className="text-right font-medium text-foreground tabular-nums">
                    {formatHour(calSettings.workStartHour)}–{formatHour(calSettings.workEndHour)}
                  </dd>
                </div>
              </dl>
              <div className="mt-2.5 border-t border-border pt-2">
                <p className="text-xs font-medium text-muted-foreground mb-1.5">
                  Holidays in {formatMonthYear(toIsoDate(miniMonthDate))}
                </p>
                {monthHolidays.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No holidays this month</p>
                ) : (
                  <ul className="space-y-1.5">
                    {monthHolidays.map((h) => (
                      <li key={h.id} className="flex items-center justify-between gap-2 text-xs">
                        <span className="flex items-center gap-2 min-w-0">
                          <span
                            className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                              h.kind === 'public' ? 'bg-rose-500' : 'bg-amber-500'
                            }`}
                          />
                          <span className="truncate text-foreground">{h.name}</span>
                        </span>
                        <span className="shrink-0 tabular-nums text-muted-foreground">
                          {formatShortDate(h.date)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MEETINGS SIDEBAR */}
      {activeModule === 'meetings' && (
        <div className="flex flex-col h-full overflow-hidden">
          <div className="h-14 px-4 border-b border-sidebar-border flex items-center justify-between shrink-0">
            <h2 className="text-base font-semibold text-foreground">Meetings</h2>
            <span className="text-xs text-muted-foreground">Video Rooms</span>
          </div>

          <div className="flex-1 p-3 pb-20 overflow-y-auto">
            <div className="px-3 mb-1.5 flex items-center justify-between">
              <p className="text-xs font-medium text-muted-foreground">
                Rooms &amp; Schedule
              </p>
              {currentUser.orgRole !== 'guest' && (
                <SidebarSectionAddButton
                  tooltip="New Meeting"
                  ariaLabel="New Meeting"
                  onClick={() => setCreateMeetingModalOpen(true)}
                />
              )}
            </div>
            <div className="space-y-2">
              {meetings
                .filter((m) => canViewMeeting(currentUser, m))
                .map((m) => {
                  const active = activeMeetingId === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setActiveMeetingId(m.id)}
                      className={`w-full text-left rounded-lg border p-3 transition-[background-color,border-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                        active
                          ? 'border-primary/40 bg-primary/10'
                          : 'border-border bg-background/60 hover:bg-sidebar-accent'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1 mb-1.5">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                            m.status === 'live'
                              ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                              : m.status === 'upcoming'
                                ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                                : 'bg-muted text-muted-foreground'
                          }`}
                        >
                          <Video className="h-3 w-3" />
                          {m.status === 'live'
                            ? 'LIVE'
                            : m.status === 'upcoming'
                              ? 'UPCOMING'
                              : 'RECORDED'}
                        </span>
                        <span className="text-xs font-mono text-muted-foreground tabular-nums">
                          {m.duration}
                        </span>
                      </div>
                      <p className="text-sm font-semibold text-foreground line-clamp-2">{m.title}</p>
                      <p className="mt-1 text-xs text-muted-foreground">{m.timeLabel}</p>
                    </button>
                  );
                })}
            </div>
          </div>
        </div>
      )}

      {/* WORKSPACE SIDEBAR */}
      {activeModule === 'workspace' && activeBaseAsset && (() => {
        const baseId = activeBaseAsset.id;
        const initCount = baseRecords.filter((r) => r.tableId === baseId).length;
        const accCount = baseAccounts.filter((a) => a.baseAssetId === baseId).length;
        const msCount = baseMilestones.filter((m) => m.baseAssetId === baseId).length;
        const customTablesForBase = baseCustomTables.filter((t) => t.baseAssetId === baseId);

        const allTables = [
          { id: 'initiatives', name: 'Initiatives', count: initCount, Icon: Table2 },
          { id: 'accounts', name: 'Accounts', count: accCount, Icon: Building2 },
          { id: 'milestones', name: 'Milestones', count: msCount, Icon: Flag },
          ...customTablesForBase.map((ct) => ({
            id: ct.id,
            name: ct.name,
            count: ct.rows.length,
            Icon: Table2,
          })),
        ];

        const q = baseTableSearch.trim().toLowerCase();
        const visibleTables = q
          ? allTables.filter((t) => t.name.toLowerCase().includes(q))
          : allTables;

        const canEditBase = canEditAsset(currentUser, activeBaseAsset, spaces, teams);

        const handleCreateCustomTable = (e: React.FormEvent) => {
          e.preventDefault();
          if (!newBaseTableName.trim()) return;
          addBaseCustomTable(baseId, newBaseTableName);
          setNewBaseTableName('');
          setAddingBaseTable(false);
        };

        return (
          <div className="flex flex-col h-full overflow-hidden">
            {/* Contextual Header: Base Title */}
            <div className="h-14 px-4 border-b border-sidebar-border flex items-center justify-between gap-2 shrink-0">
              <h2 className="text-base font-semibold text-foreground truncate">
                {activeBaseAsset.title}
              </h2>
              <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground shrink-0">
                <Database className="h-3 w-3" />
                Base
              </span>
            </div>

            {/* Search Tables */}
            <div className="px-3 pt-3 pb-2 shrink-0">
              <SearchInput
                size="sm"
                value={baseTableSearch}
                onChange={setBaseTableSearch}
                placeholder="Search tables..."
              />
            </div>

            {/* Tables List */}
            <div className="flex-1 px-2.5 pb-20 overflow-y-auto">
              <div className="px-3 mb-1.5 flex items-center justify-between text-xs font-medium text-muted-foreground">
                <div className="flex items-center gap-1.5">
                  <span>Tables</span>
                  <span className="font-mono tabular-nums">{allTables.length}</span>
                </div>
                {canEditBase && (
                  <SidebarSectionAddButton
                    tooltip="New Table"
                    onClick={() => setAddingBaseTable(true)}
                  />
                )}
              </div>

              <div className="space-y-0.5">
                {addingBaseTable && canEditBase && (
                  <form
                    onSubmit={handleCreateCustomTable}
                    className="mb-1.5 rounded-md border border-border bg-card p-2 space-y-2"
                  >
                    <input
                      type="text"
                      autoFocus
                      value={newBaseTableName}
                      onChange={(e) => setNewBaseTableName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          setAddingBaseTable(false);
                          setNewBaseTableName('');
                        }
                      }}
                      placeholder="Table name (e.g. QA Cases)..."
                      className="w-full h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                    />
                    <div className="flex items-center justify-end gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 text-xs"
                        onClick={() => {
                          setAddingBaseTable(false);
                          setNewBaseTableName('');
                        }}
                      >
                        Cancel
                      </Button>
                      <Button
                        type="submit"
                        size="sm"
                        className="h-7 text-xs"
                        disabled={!newBaseTableName.trim()}
                      >
                        Create
                      </Button>
                    </div>
                  </form>
                )}

                {visibleTables.length === 0 ? (
                  <p className="px-2 py-4 text-center text-xs text-muted-foreground">
                    No tables match &ldquo;{baseTableSearch}&rdquo;.
                  </p>
                ) : (
                  visibleTables.map(({ id, name, count, Icon }) => {
                    const isActive = activeBaseTableId === id && activeBaseViewMode === 'table';
                    const isSelectedTable = activeBaseTableId === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => {
                          setActiveBaseTableId(id);
                          setActiveBaseViewMode('table');
                        }}
                        className={`w-full h-9 flex items-center justify-between gap-2 rounded-md px-2.5 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.98] ${
                          isActive
                            ? 'bg-primary/10 text-primary font-semibold'
                            : isSelectedTable
                              ? 'bg-muted/70 text-foreground font-medium'
                              : 'text-foreground hover:bg-sidebar-accent'
                        }`}
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <Icon
                            className={`h-3.5 w-3.5 shrink-0 ${
                              isActive ? 'text-primary' : 'text-muted-foreground'
                            }`}
                          />
                          <span className="truncate text-[13px]">{name}</span>
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[11px] font-mono tabular-nums shrink-0 ${
                            isActive
                              ? 'bg-primary/15 text-primary'
                              : 'bg-muted text-muted-foreground'
                          }`}
                        >
                          {count}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {activeModule === 'workspace' && !activeBaseAsset && (
        <div className="flex flex-col h-full overflow-hidden">
          <div className="h-14 px-4 border-b border-sidebar-border flex items-center justify-between shrink-0">
            <h2 className="text-base font-semibold text-foreground">Workspace</h2>
          </div>

          <div className="flex-1 p-3 pb-20 overflow-y-auto">
            <p className="px-3 mb-1.5 text-xs font-medium text-muted-foreground">
              Drive
            </p>
            <div className="space-y-0.5 mb-5">
              {(
                [
                  { id: 'all', label: 'All Files', Icon: FolderClosed },
                  { id: 'my-drive', label: 'My Drive', Icon: HardDrive },
                  { id: 'shared-with-me', label: 'Shared with Me', Icon: Users },
                  { id: 'starred', label: 'Starred', Icon: Star },
                ] as { id: DriveSection; label: string; Icon: React.FC<{ className?: string }> }[]
              ).map(({ id, label, Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setDriveSection(id);
                    setSelectedSpaceId(null);
                    setActiveAssetId(null);
                  }}
                  className={`w-full h-9 flex items-center gap-2.5 rounded-md px-3 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                    driveSection === id && !selectedSpaceId
                      ? 'bg-primary/10 text-primary font-semibold'
                      : 'text-foreground hover:bg-sidebar-accent'
                  }`}
                >
                  <Icon className="h-4 w-4 opacity-75" />
                  <span>{label}</span>
                </button>
              ))}
            </div>

            <div className="px-3 mb-1.5 flex items-center justify-between">
              <p className="text-xs font-medium text-muted-foreground">
                Spaces
              </p>
              {canCreateSpaceHere && (
                <SidebarSectionAddButton
                  tooltip="New Space"
                  onClick={() => setCreateSpaceOpen(true)}
                />
              )}
            </div>
            <div className="space-y-0.5">
              {visibleSpaces.map((space) => {
                const active = selectedSpaceId === space.id;
                const assetCount = assets.filter(
                  (a) =>
                    a.spaceId === space.id &&
                    canViewAsset(currentUser, a, spaces, teams) &&
                    (!activeProjectScope || Boolean(a.projectIds?.includes(activeProjectScope)))
                ).length;
                const dimmed = Boolean(activeProjectScope) && assetCount === 0 && !active;
                return (
                  <button
                    key={space.id}
                    type="button"
                    onClick={() => {
                      setSelectedSpaceId(space.id);
                      setDriveSection('wiki');
                      setActiveAssetId(null);
                    }}
                    className={`w-full h-9 flex items-center justify-between gap-2 rounded-md px-3 text-sm transition-[background-color,color,opacity,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                      active
                        ? 'bg-primary/10 text-primary font-semibold'
                        : dimmed
                          ? 'text-foreground opacity-55 hover:opacity-100 hover:bg-sidebar-accent'
                          : 'text-foreground hover:bg-sidebar-accent'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <SpaceIcon icon={space.icon} className="h-4 w-4 opacity-75 shrink-0" />
                      <span className="truncate">{space.name}</span>
                      {space.visibility === 'private' && (
                        <Lock className="h-3 w-3 opacity-60 shrink-0" />
                      )}
                    </span>
                    <span className="text-xs font-mono opacity-75 tabular-nums shrink-0">
                      {assetCount}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          <CreateSpaceDialog
            open={createSpaceOpen}
            onOpenChange={setCreateSpaceOpen}
            onCreated={(created) => {
              setSelectedSpaceId(created.id);
              setDriveSection('wiki');
              setActiveAssetId(null);
            }}
          />
        </div>
      )}

      {/* TASKS SIDEBAR */}
      {activeModule === 'tasks' && (() => {
        const allViewableProjects = projects.filter(
          (p) => p.status !== 'archived' && canViewProject(currentUser, p, teams)
        );
        const viewableProjectIds = new Set(allViewableProjects.map((p) => p.id));
        const scopedTasks = (
          activeProjectScope
            ? tasks.filter((t) => t.projectId === activeProjectScope)
            : tasks
        ).filter((t) => !t.projectId || viewableProjectIds.has(t.projectId));
        const triageCount = scopedTasks.filter((t) => t.status === 'triage').length;
        const reportedByMeCount = scopedTasks.filter((t) => t.reporterId === currentUser.id).length;
        const activePersonalTasks = scopedTasks.filter(
          (t) =>
            t.assigneeId === currentUser.id &&
            t.issueType !== 'epic' &&
            t.status !== 'triage' &&
            t.status !== 'declined'
        );
        const viewableProjects = allViewableProjects.filter(
          (p) => projectTeamFilter === 'all' || p.ownerTeamId === projectTeamFilter
        );

        return (
          <div className="flex flex-col h-full overflow-hidden">
            <div className="h-14 px-4 border-b border-sidebar-border flex items-center justify-between shrink-0">
              <h2 className="text-base font-semibold text-foreground">Tasks</h2>
            </div>

            <div className="flex-1 p-3 pb-20 overflow-y-auto">
              <p className="px-3 mb-1.5 text-xs font-medium text-muted-foreground">
                My Tasks
              </p>
              <div className="space-y-0.5 mb-5">
                {(
                  [
                    {
                      id: 'today',
                      label: 'Today',
                      count: activePersonalTasks.filter(
                        (t) => !t.completed && getTaskDateBucket(t.dueDate, t.completed, t.status) === 'today'
                      ).length,
                    },
                    {
                      id: 'upcoming',
                      label: 'Upcoming',
                      count: activePersonalTasks.filter(
                        (t) => !t.completed && getTaskDateBucket(t.dueDate, t.completed, t.status) === 'upcoming'
                      ).length,
                    },
                    {
                      id: 'overdue',
                      label: 'Overdue',
                      count: activePersonalTasks.filter(
                        (t) => !t.completed && getTaskDateBucket(t.dueDate, t.completed, t.status) === 'overdue'
                      ).length,
                    },
                    {
                      id: 'completed',
                      label: 'Completed',
                      count: activePersonalTasks.filter((t) => t.completed).length,
                    },
                  ] as const
                ).map((v) => {
                  const active = taskScope === 'my' && tasksFilter === v.id;
                  return (
                    <button
                      key={v.id}
                      type="button"
                      onClick={() => {
                        setTaskScope('my');
                        setTasksFilter(v.id);
                        setSelectedTaskId(null);
                      }}
                      className={`w-full h-9 flex items-center justify-between rounded-md px-3 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                        active
                          ? 'bg-primary/10 text-primary font-semibold'
                          : 'text-foreground hover:bg-sidebar-accent'
                      }`}
                    >
                      <span>{v.label}</span>
                      <span className="text-xs font-mono opacity-75 tabular-nums">{v.count}</span>
                    </button>
                  );
                })}
              </div>

              <p className="px-3 mb-1.5 text-xs font-medium text-muted-foreground">
                Issues
              </p>
              <div className="space-y-0.5 mb-5">
                <button
                  type="button"
                  onClick={() => {
                    setTaskScope('triage');
                    setSelectedTaskId(null);
                  }}
                  className={`w-full h-9 flex items-center justify-between rounded-md px-3 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                    taskScope === 'triage'
                      ? 'bg-primary/10 text-primary font-semibold'
                      : 'text-foreground hover:bg-sidebar-accent'
                  }`}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <Inbox className="h-4 w-4 opacity-80 shrink-0" />
                    <span className="truncate">Triage</span>
                  </span>
                  {triageCount > 0 ? (
                    <span
                      className={`rounded-full px-1.5 py-0.5 text-[10px] font-mono font-semibold tabular-nums ${
                        taskScope === 'triage'
                          ? 'bg-primary text-primary-foreground'
                          : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                      }`}
                    >
                      <NumberFlow value={triageCount} />
                    </span>
                  ) : (
                    <span className="text-xs font-mono opacity-60 tabular-nums">0</span>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setTaskScope('reported');
                    setSelectedTaskId(null);
                  }}
                  className={`w-full h-9 flex items-center justify-between rounded-md px-3 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                    taskScope === 'reported'
                      ? 'bg-primary/10 text-primary font-semibold'
                      : 'text-foreground hover:bg-sidebar-accent'
                  }`}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <Flag className="h-4 w-4 opacity-80 shrink-0" />
                    <span className="truncate">Reported by Me</span>
                  </span>
                  <span className="text-xs font-mono opacity-75 tabular-nums">
                    {reportedByMeCount}
                  </span>
                </button>
              </div>

              <div className="px-3 mb-1.5 flex items-center justify-between">
                <p className="text-xs font-medium text-muted-foreground">
                  Projects
                </p>
                {currentUser.orgRole !== 'guest' && (
                  <SidebarSectionAddButton
                    tooltip="New Project"
                    onClick={() => openCreateProjectDialog()}
                  />
                )}
              </div>

              {currentUser.orgRole !== 'guest' && teams.length > 1 && (
                <div className="mb-2 px-1">
                  <Select
                    size="sm"
                    value={projectTeamFilter}
                    onValueChange={setProjectTeamFilter}
                    options={[
                      { value: 'all', label: 'All Teams' },
                      ...teams.map((t): SelectOption => ({
                        value: t.id,
                        label: `${t.name} (@${t.handle})`,
                      })),
                    ]}
                    aria-label="Filter projects by team"
                    className="w-full"
                    renderValue={(opt) => (
                      <span className="inline-flex items-center gap-1.5 truncate text-xs">
                        <Users className="h-3 w-3 text-muted-foreground shrink-0" />
                        <span className="truncate">{opt?.label ?? 'All Teams'}</span>
                      </span>
                    )}
                  />
                </div>
              )}

              <div className="space-y-0.5">
                {viewableProjects.map((proj) => {
                  const active = taskScope === 'project' && activeProjectId === proj.id;
                  const canManage = canManageProject(currentUser, proj, teams);
                  const ownerTeam = proj.ownerTeamId
                    ? teams.find((t) => t.id === proj.ownerTeamId)
                    : undefined;
                  const openCount = tasks.filter(
                    (t) =>
                      !t.completed &&
                      t.issueType !== 'epic' &&
                      t.status !== 'triage' &&
                      t.status !== 'declined' &&
                      t.projectId === proj.id
                  ).length;
                  return (
                    <div
                      key={proj.id}
                      className={`group flex items-center gap-1 rounded-md pr-1 transition-[background-color,color] duration-150 ${
                        active
                          ? 'bg-primary/10 text-primary'
                          : 'text-foreground hover:bg-sidebar-accent'
                      }`}
                    >
                      <Tooltip
                        content={
                          ownerTeam
                            ? `Owned by ${ownerTeam.name} (@${ownerTeam.handle})`
                            : proj.visibility === 'private'
                              ? 'Private project'
                              : 'Cross-functional project'
                        }
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setTaskScope('project');
                            setActiveProjectId(proj.id);
                            setSelectedTaskId(null);
                          }}
                          className={`flex-1 min-w-0 h-9 flex items-center justify-between gap-2 pl-3 pr-1.5 text-sm transition-[transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                            active ? 'font-semibold' : ''
                          }`}
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            <span
                              className="h-2.5 w-2.5 rounded-full shrink-0"
                              style={{ backgroundColor: proj.color }}
                            />
                            <span className="rounded border border-border/80 bg-muted/60 px-1 py-0.5 text-[10px] font-mono font-semibold tracking-tight text-muted-foreground shrink-0">
                              {proj.key}
                            </span>
                            <span className="truncate">{proj.name}</span>
                            {proj.visibility === 'private' && (
                              <Lock className="h-3 w-3 opacity-60 shrink-0" />
                            )}
                          </span>
                          <span className="text-xs font-mono opacity-75 tabular-nums shrink-0">
                            {openCount}
                          </span>
                        </button>
                      </Tooltip>

                      {canManage && (
                        <Tooltip content="Edit project" side="right">
                          <button
                            type="button"
                            onClick={() => openEditProjectDialog(proj.id)}
                            aria-label={`Edit ${proj.name}`}
                            className="h-7 w-7 rounded-md inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-background/80 opacity-0 group-hover:opacity-100 focus-within:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 transition-[opacity,color,background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] cursor-pointer shrink-0"
                          >
                            <Settings className="h-3.5 w-3.5" />
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        );
      })()}

      {/* APPROVALS SIDEBAR */}
      {activeModule === 'approvals' && (() => {
        const viewableApprovals = approvals.filter((a) => canViewApproval(currentUser, a));
        return (
          <div className="flex flex-col h-full overflow-hidden">
            <div className="h-14 px-4 border-b border-sidebar-border flex items-center justify-between shrink-0">
              <h2 className="text-base font-semibold text-foreground">Approvals</h2>
            </div>

            <div className="flex-1 p-3 pb-20 overflow-y-auto">
              <p className="px-3 mb-1.5 text-xs font-medium text-muted-foreground">
                Queues
              </p>
              <div className="space-y-0.5 mb-5">
                {(
                  [
                    {
                      id: 'pending',
                      label: 'Pending My Approval',
                      count: viewableApprovals.filter((a) => isApprovalPendingForUser(currentUser, a)).length,
                      Icon: Clock,
                    },
                    {
                      id: 'approved',
                      label: 'Approved',
                      count: viewableApprovals.filter((a) => a.status === 'approved').length,
                      Icon: CheckCircle2,
                    },
                    {
                      id: 'rejected',
                      label: 'Rejected',
                      count: viewableApprovals.filter((a) => a.status === 'rejected').length,
                      Icon: XCircle,
                    },
                    {
                      id: 'all',
                      label: 'All Requests',
                      count: viewableApprovals.length,
                      Icon: Inbox,
                    },
                  ] as const
                ).map(({ id, label, count, Icon }) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setApprovalsFilter(id)}
                    className={`w-full h-9 flex items-center justify-between rounded-md px-3 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                      approvalsFilter === id
                        ? 'bg-primary/10 text-primary font-semibold'
                        : 'text-foreground hover:bg-sidebar-accent'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 truncate">
                      <Icon className="h-4 w-4 opacity-75 shrink-0" />
                      <span className="truncate">{label}</span>
                    </span>
                    <span className="font-mono text-xs tabular-nums shrink-0">{count}</span>
                  </button>
                ))}
              </div>

              {(() => {
                const archiveAsset =
                  approvals
                    .map((a) => a.archiveBaseId)
                    .filter((id): id is string => Boolean(id))
                    .map((id) => assets.find((a) => a.id === id))
                    .find(
                      (a): a is (typeof assets)[number] =>
                        Boolean(a && canViewAsset(currentUser, a, spaces, teams))
                    ) ??
                  assets.find((a) => a.type === 'base' && canViewAsset(currentUser, a, spaces, teams));
                const canOpenArchive = Boolean(
                  archiveAsset && canViewAsset(currentUser, archiveAsset, spaces, teams)
                );
                return (
                  <div className="rounded-lg border border-border bg-background/70 p-3">
                    <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                      <Database className="h-4 w-4 text-primary" />
                      <span>Base Archive</span>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
                      Every decision is synced to Chat cards and logged in Base.
                    </p>
                    {archiveAsset && canOpenArchive ? (
                      <button
                        type="button"
                        onClick={() => openWorkspaceAsset(archiveAsset.id)}
                        className="mt-2.5 text-xs font-semibold text-primary hover:underline cursor-pointer"
                      >
                        Open Archive in Base →
                      </button>
                    ) : (
                      <p className="mt-2 text-[11px] text-muted-foreground/80">
                        Archive access restricted to Roadmap Space members.
                      </p>
                    )}
                  </div>
                );
              })()}
            </div>
          </div>
        );
      })()}

      {/* CONTACTS SIDEBAR */}
      {activeModule === 'contacts' && (() => {
        const isGuest = currentUser.orgRole === 'guest';
        const viewablePublishedAgentsCount = agents.filter(
          (a) => a.status === 'published' && canViewAgent(currentUser, a, teams, projects)
        ).length;
        const directoryTabs: {
          id: 'org' | 'teams' | 'groups' | 'external' | 'agents';
          label: string;
          Icon: typeof Users;
          count?: number;
        }[] = isGuest
          ? [
              { id: 'org', label: 'Collaborators', Icon: Users },
              { id: 'external', label: 'My Organization', Icon: Globe },
              { id: 'agents', label: 'AI Agents', Icon: Bot, count: viewablePublishedAgentsCount },
            ]
          : [
              { id: 'org', label: 'Org Chart', Icon: Building2 },
              { id: 'teams', label: 'Teams', Icon: Users },
              { id: 'groups', label: 'User Groups', Icon: UsersRound },
              { id: 'external', label: 'External Contacts', Icon: Globe },
              { id: 'agents', label: 'AI Agents', Icon: Bot, count: viewablePublishedAgentsCount },
            ];

        return (
          <div className="flex flex-col h-full overflow-hidden">
            <div className="h-14 px-4 border-b border-sidebar-border flex items-center justify-between shrink-0">
              <h2 className="text-base font-semibold text-foreground">Contacts</h2>
            </div>

            <div className="flex-1 p-3 pb-20 overflow-y-auto">
              <p className="px-3 mb-1.5 text-xs font-medium text-muted-foreground">
                Directory
              </p>
              <div className="space-y-0.5 mb-5">
                {directoryTabs.map(({ id, label, Icon, count }) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setContactsTab(id)}
                    className={`w-full h-9 flex items-center justify-between gap-2 rounded-md px-3 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                      contactsTab === id
                        ? 'bg-primary/10 text-primary font-semibold'
                        : 'text-foreground hover:bg-sidebar-accent'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <Icon className="h-4 w-4 opacity-75 shrink-0" />
                      <span className="truncate">{label}</span>
                    </span>
                    {typeof count === 'number' && (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-mono tabular-nums text-muted-foreground shrink-0">
                        {count}
                      </span>
                    )}
                  </button>
                ))}
              </div>

              {!isGuest && contactsTab === 'org' && (
                <>
                  <p className="px-3 mb-1.5 text-xs font-medium text-muted-foreground">
                    Departments
                  </p>
                  <div className="space-y-0.5">
                    {departments.map((dept) => {
                      const isChild = Boolean(dept.parentId);
                      const isGrandChild = Boolean(
                        dept.parentId && departments.find((p) => p.id === dept.parentId)?.parentId
                      );
                      return (
                        <button
                          key={dept.id}
                          type="button"
                          onClick={() => setSelectedDepartmentId(dept.id)}
                          className={`w-full h-9 flex items-center justify-between rounded-md pr-3 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                            isGrandChild ? 'pl-8' : isChild ? 'pl-5' : 'pl-3'
                          } ${
                            selectedDepartmentId === dept.id
                              ? 'bg-primary/10 text-primary font-semibold'
                              : 'text-foreground hover:bg-sidebar-accent'
                          }`}
                        >
                          <span className="flex items-center gap-1.5 truncate">
                            <ChevronRight className="h-3.5 w-3.5 opacity-50 shrink-0" />
                            <span className="truncate">{dept.name}</span>
                          </span>
                          <span className="text-xs font-mono text-muted-foreground tabular-nums">
                            {dept.memberCount}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          </div>
        );
      })()}

      {/* ADMIN SIDEBAR */}
      {activeModule === 'admin' && (
        <div className="flex flex-col h-full overflow-hidden">
          <div className="h-14 px-4 border-b border-sidebar-border flex items-center justify-between shrink-0">
            <h2 className="text-base font-semibold text-foreground">Admin</h2>
          </div>

          <div className="flex-1 p-3 pb-20 overflow-y-auto">
            <p className="px-3 mb-1.5 text-xs font-medium text-muted-foreground">
              Organization
            </p>
            <div className="space-y-0.5 mb-4">
              <button
                type="button"
                onClick={() => setAdminTab('teams')}
                className={`w-full h-9 flex items-center justify-between gap-2 rounded-md px-3 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                  adminTab === 'teams'
                    ? 'bg-primary/10 text-primary font-semibold'
                    : 'text-foreground hover:bg-sidebar-accent'
                }`}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <Users className="h-4 w-4 opacity-75 shrink-0" />
                  <span className="truncate">Teams &amp; Spaces</span>
                </span>
                <span className="text-xs font-mono opacity-75 tabular-nums shrink-0">
                  {teams.length}
                </span>
              </button>
            </div>

            <p className="px-3 mb-1.5 text-xs font-medium text-muted-foreground">
              Security &amp; Controls
            </p>
            <div className="space-y-0.5">
              {(
                [
                  { id: 'dlp', label: 'Security & DLP', Icon: ShieldAlert },
                  { id: 'sso', label: 'SSO & Directory Sync', Icon: KeyRound },
                  { id: 'ai_gov', label: 'AI Governance', Icon: Cpu },
                  { id: 'audit', label: 'Audit Logs', Icon: FileSearch },
                ] as const
              ).map(({ id, label, Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setAdminTab(id)}
                  className={`w-full h-9 flex items-center gap-2.5 rounded-md px-3 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                    adminTab === id
                      ? 'bg-primary/10 text-primary font-semibold'
                      : 'text-foreground hover:bg-sidebar-accent'
                  }`}
                >
                  <Icon className="h-4 w-4 opacity-75" />
                  <span>{label}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* AGENTS SIDEBAR */}
      {activeModule === 'agents' && (
        <div className="flex flex-col h-full overflow-hidden">
          <div className="h-14 px-4 border-b border-sidebar-border flex items-center justify-between shrink-0">
            <h2 className="text-base font-semibold text-foreground">Agents</h2>
          </div>

          <div className="flex-1 overflow-y-auto p-3 pb-20 space-y-4">
            <div className="space-y-0.5">
              {(
                [
                  { id: 'directory', label: 'All Agents', Icon: Bot, count: viewableAgents.length },
                  ...(currentUser.orgRole !== 'guest'
                    ? [
                        {
                          id: 'my-agents' as const,
                          label: 'My Personal',
                          Icon: Lock,
                          count: viewableAgents.filter((a) => a.visibility === 'personal').length,
                        },
                        {
                          id: 'team-org' as const,
                          label: 'Team & Org',
                          Icon: Users,
                          count: viewableAgents.filter((a) => a.visibility !== 'personal').length,
                        },
                        {
                          id: 'audit' as const,
                          label: 'Activity',
                          Icon: Activity,
                          count: undefined,
                        },
                      ]
                    : []),
                ] satisfies {
                  id: 'directory' | 'my-agents' | 'team-org' | 'audit';
                  label: string;
                  Icon: React.ComponentType<{ className?: string }>;
                  count?: number;
                }[]
              ).map(({ id, label, Icon, count }) => {
                const active = !activeAgentId && activeAgentsView === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => openAgentsDirectory(id)}
                    className={`w-full h-9 flex items-center justify-between gap-2 rounded-md px-3 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                      active
                        ? 'bg-primary/10 text-primary font-semibold'
                        : 'text-foreground hover:bg-sidebar-accent'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <Icon className="h-4 w-4 opacity-75 shrink-0" />
                      <span className="truncate">{label}</span>
                    </span>
                    {count !== undefined && (
                      <span className="text-xs font-mono opacity-75 tabular-nums shrink-0">
                        {count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="pt-3 border-t border-sidebar-border/80 space-y-0.5">
              <div className="px-3 mb-1.5 flex items-center justify-between text-xs font-medium text-muted-foreground">
                <div className="flex items-center gap-1.5">
                  <span>Available</span>
                  <span className="font-mono tabular-nums">{viewableAgents.length}</span>
                </div>
                {canCreateAgentHere && (
                  <SidebarSectionAddButton
                    tooltip="New Agent"
                    onClick={() => setAgentDialogOpen(true)}
                  />
                )}
              </div>
              {viewableAgents.map((ag) => {
                const active = activeAgentId === ag.id;
                return (
                  <button
                    key={ag.id}
                    type="button"
                    onClick={() => openAgent(ag.id, 'playground')}
                    className={`w-full flex items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                      active
                        ? 'bg-primary/10 text-foreground'
                        : 'hover:bg-sidebar-accent text-foreground'
                    }`}
                  >
                    <AgentAvatar icon={ag.icon} tone={ag.accentTone} size="xs" />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-1.5">
                        <span
                          className={`text-xs truncate ${
                            active ? 'font-semibold text-primary' : 'font-medium text-foreground'
                          }`}
                        >
                          {ag.name}
                        </span>
                        {ag.status !== 'published' && (
                          <Tooltip content={ag.status === 'paused' ? 'Paused' : 'Draft'}>
                            <span
                              className="h-1.5 w-1.5 rounded-full bg-amber-500 shrink-0"
                              aria-label={ag.status === 'paused' ? 'Paused' : 'Draft'}
                            />
                          </Tooltip>
                        )}
                      </div>
                      <div className="text-[11px] font-mono text-muted-foreground truncate">
                        @{ag.handle}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </aside>
  );
};
