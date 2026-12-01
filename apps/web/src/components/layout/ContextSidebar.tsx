import React, { useMemo, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import NumberFlow from '@number-flow/react';
import {
  Archive,
  ArrowLeft,
  Building2,
  Calendar as CalendarIcon,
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
  Pencil,
  Plus,
  Search,
  Send,
  ShieldAlert,
  Star,
  Table2,
  Users,
  UsersRound,
  Video,
} from 'lucide-react';
import { useAchilles, type ChatFilter } from '../../store/AchillesContext';
import type { CalendarLayer, DriveSection, MailFolder, WorkspaceAssetType } from '../../types/achilles';
import { CreateSpaceDialog } from '../overlays/CreateSpaceDialog';
import { ASSET_META } from '../ui/AssetBadge';
import { Button, buttonVariants } from '../ui/button';
import { GroupAvatar } from '../ui/GroupAvatar';
import { Select, type SelectOption } from '../ui/select';
import { SpaceIcon } from '../ui/SpaceIcon';
import { Tooltip } from '../ui/tooltip';
import { UserAvatar } from '../ui/UserAvatar';
import { cn } from '../../lib/cn';
import {
  canCreateSpace,
  canEditInSpace,
  canViewAsset,
  canViewSpace,
} from '../../lib/permissions';
import { getTaskDateBucket } from '../../lib/taskDates';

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
    openComposeMail,
    openDocsSection,
    // Calendar
    calendarLayers,
    toggleCalendarLayer,
    secondaryTimezone,
    setSecondaryTimezone,
    // Meetings
    meetings,
    activeMeetingId,
    setActiveMeetingId,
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
    createWorkspaceAsset,
    openBaseTemplateModal,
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
    currentUser,
    teams,
    tasks,
    projects,
    taskScope,
    setTaskScope,
    activeProjectId,
    setActiveProjectId,
    setSelectedTaskId,
    tasksFilter,
    setTasksFilter,
    createProject,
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
    // Global
    openWorkspaceAsset,
  } = useAchilles();

  const [chatSearch, setChatSearch] = useState('');
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectTeamId, setNewProjectTeamId] = useState<string>('__none__');
  const [projectTeamFilter, setProjectTeamFilter] = useState<string>('all');
  const [createSpaceOpen, setCreateSpaceOpen] = useState(false);
  const [baseTableSearch, setBaseTableSearch] = useState('');
  const [addingBaseTable, setAddingBaseTable] = useState(false);
  const [newBaseTableName, setNewBaseTableName] = useState('');

  const visibleSpaces = useMemo(
    () => spaces.filter((s) => canViewSpace(currentUser, s, teams)),
    [spaces, currentUser, teams]
  );

  const activeWorkspaceSpace = useMemo(
    () => (selectedSpaceId ? spaces.find((s) => s.id === selectedSpaceId) ?? null : null),
    [spaces, selectedSpaceId]
  );

  const canCreateSpaceHere = useMemo(
    () => canCreateSpace(currentUser, teams, spaceCreationPolicy),
    [currentUser, teams, spaceCreationPolicy]
  );

  const canCreateInActiveSpace = useMemo(
    () => (activeWorkspaceSpace ? canEditInSpace(currentUser, activeWorkspaceSpace, teams) : true),
    [activeWorkspaceSpace, currentUser, teams]
  );

  const activeBaseAsset = useMemo(
    () =>
      activeAssetId
        ? assets.find((a) => a.id === activeAssetId && a.type === 'base') ?? null
        : null,
    [activeAssetId, assets]
  );

  const filteredConversations = useMemo(() => {
    const q = chatSearch.trim().toLowerCase();
    return channels
      .filter((ch) => {
        if (chatFilter === 'unread' && ch.unread === 0) return false;
        if (chatFilter === 'groups' && ch.kind !== 'channel') return false;
        if (chatFilter === 'dms' && ch.kind !== 'dm') return false;
        if (q) {
          const matchName = ch.name.toLowerCase().includes(q);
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
  }, [channels, messages, chatFilter, chatSearch]);

  if (!sidebarOpen || activeModule === 'home') return null;

  const mailCounts: Record<MailFolder, number> = {
    inbox: emails.filter((e) => e.folder === 'inbox' && e.unread).length,
    starred: emails.filter((e) => e.starred).length,
    sent: emails.filter((e) => e.folder === 'sent').length,
    drafts: emails.filter((e) => e.folder === 'drafts').length,
    archive: emails.filter((e) => e.folder === 'archive').length,
  };

  return (
    <aside className="w-[264px] shrink-0 border-r border-sidebar-border bg-sidebar flex flex-col overflow-hidden">
      {/* LARK MESSENGER CHAT SIDEBAR */}
      {activeModule === 'chat' && (
        <div className="flex flex-col h-full overflow-hidden">
          <div className="h-14 px-4 border-b border-sidebar-border flex items-center justify-between shrink-0">
            <h2 className="text-base font-semibold text-foreground">Messenger</h2>
            <Menu.Root>
              <Tooltip content="New Group Chat or DM">
                <Menu.Trigger
                  aria-label="New conversation"
                  className="h-8 w-8 rounded-md border border-border bg-background hover:bg-accent text-foreground inline-flex items-center justify-center transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer"
                >
                  <Plus className="h-4 w-4" />
                </Menu.Trigger>
              </Tooltip>
              <Menu.Portal>
                <Menu.Positioner sideOffset={6} align="end" className="z-50">
                  <Menu.Popup className="w-52 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                    <Menu.Item
                      onClick={() => openCreateGroupModal([])}
                      className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                    >
                      <UsersRound className="h-4 w-4 text-primary" />
                      <span>New Group Chat</span>
                    </Menu.Item>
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
            {/* Search Conversations */}
            <div className="relative">
              <Search className="h-4 w-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={chatSearch}
                onChange={(e) => setChatSearch(e.target.value)}
                placeholder="Search conversations..."
                className="w-full h-9 rounded-md border border-input bg-background pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
              />
            </div>

            {/* Filter Tabs */}
            <div className="grid grid-cols-4 gap-0.5 rounded-md bg-muted/70 p-0.5">
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'unread', label: 'Unread' },
                  { id: 'groups', label: 'Groups' },
                  { id: 'dms', label: 'DMs' },
                ] as { id: ChatFilter; label: string }[]
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setChatFilter(tab.id)}
                  className={`rounded-[5px] py-1 text-xs font-medium transition-colors duration-150 cursor-pointer ${
                    chatFilter === tab.id
                      ? 'bg-background text-foreground shadow-2xs'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {/* Unified Lark Conversation List */}
          <div className="flex-1 overflow-y-auto p-2.5 space-y-0.5">
            {filteredConversations.length === 0 ? (
              <div className="py-8 px-3 text-center text-sm text-muted-foreground">
                No conversations match this filter.
              </div>
            ) : (
              filteredConversations.map(({ channel: ch, lastMsg }) => {
                const active = activeChannelId === ch.id;
                const peer = ch.kind === 'dm' ? getUserById(ch.dmUserId ?? 'u-jordan') : null;
                const snippet = lastMsg
                  ? lastMsg.isSystem
                    ? lastMsg.content
                    : `${ch.kind === 'channel' ? `${getUserById(lastMsg.senderId).name.split(' ')[0]}: ` : ''}${lastMsg.content}`
                  : ch.description;

                return (
                  <button
                    key={ch.id}
                    type="button"
                    onClick={() => setActiveChannelId(ch.id)}
                    className={`w-full flex items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors duration-150 cursor-pointer ${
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
                            active || ch.unread > 0 ? 'font-semibold text-foreground' : 'font-medium text-foreground'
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
                        {ch.unread > 0 && (
                          <span className="shrink-0 min-w-4 h-4 px-1 rounded-full bg-primary text-[10px] font-semibold text-primary-foreground tabular-nums inline-flex items-center justify-center">
                            {ch.unread}
                          </span>
                        )}
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* MAIL SIDEBAR */}
      {activeModule === 'mail' && (
        <div className="flex flex-col h-full overflow-hidden">
          <div className="h-14 px-4 border-b border-sidebar-border flex items-center justify-between shrink-0">
            <h2 className="text-base font-semibold text-foreground">Mail</h2>
            <span className="text-xs text-muted-foreground">acme.test</span>
          </div>

          <div className="flex-1 flex flex-col p-3 overflow-y-auto">
            <div className="mb-5">
              <Button
                variant="default"
                size="md"
                className="w-full"
                onClick={() => openComposeMail()}
              >
                <Pencil className="h-4 w-4" />
                Compose Mail
              </Button>
            </div>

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
                    className={`w-full h-9 flex items-center justify-between rounded-md px-3 text-sm transition-colors duration-150 cursor-pointer ${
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
                <span className="truncate">Connected: acme.test</span>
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
            <span className="text-xs text-muted-foreground tabular-nums">Nov 30 – Dec 4</span>
          </div>

          <div className="flex-1 p-3 overflow-y-auto">
            <div className="mb-5 rounded-lg border border-border bg-background/70 p-3">
              <div className="flex items-center justify-between text-sm font-semibold text-foreground mb-2.5">
                <span>December 2026</span>
                <CalendarIcon className="h-4 w-4 text-muted-foreground" />
              </div>
              <div className="grid grid-cols-7 gap-1 text-center text-xs text-muted-foreground mb-1">
                {['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d, idx) => (
                  <span key={idx}>{d}</span>
                ))}
              </div>
              <div className="grid grid-cols-7 gap-1 text-center text-xs tabular-nums">
                {[30, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((day) => (
                  <span
                    key={day}
                    className={`py-1 rounded ${
                      day === 30
                        ? 'bg-primary text-primary-foreground font-semibold'
                        : day <= 4
                          ? 'bg-primary/10 text-primary font-medium'
                          : 'text-muted-foreground'
                    }`}
                  >
                    {day}
                  </span>
                ))}
              </div>
            </div>

            <p className="px-3 mb-1.5 text-xs font-medium text-muted-foreground">
              Calendar Layers
            </p>
            <div className="space-y-0.5 mb-5">
              {(
                [
                  { id: 'personal', label: 'Personal (Alex)', dot: 'bg-emerald-500' },
                  { id: 'team', label: 'Team (Product & Design)', dot: 'bg-blue-500' },
                  { id: 'rooms', label: 'Meeting Rooms', dot: 'bg-amber-500' },
                ] as { id: CalendarLayer; label: string; dot: string }[]
              ).map((layer) => (
                <label
                  key={layer.id}
                  className="h-9 flex items-center gap-2.5 rounded-md px-3 text-sm text-foreground hover:bg-sidebar-accent cursor-pointer"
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
            </div>

            <p className="px-3 mb-1.5 text-xs font-medium text-muted-foreground">
              Secondary Timezone
            </p>
            <div className="space-y-0.5">
              {(['SGT (UTC+8)', 'UTC (UTC+0)', 'PST (UTC-8)'] as const).map((tz) => (
                <button
                  key={tz}
                  type="button"
                  onClick={() => setSecondaryTimezone(tz)}
                  className={`w-full h-9 flex items-center justify-between rounded-md px-3 text-sm transition-colors cursor-pointer ${
                    secondaryTimezone === tz
                      ? 'bg-primary/10 text-primary font-medium'
                      : 'text-muted-foreground hover:bg-sidebar-accent hover:text-foreground'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <Clock className="h-4 w-4 opacity-70" />
                    {tz}
                  </span>
                  {secondaryTimezone === tz && <span className="h-2 w-2 rounded-full bg-primary" />}
                </button>
              ))}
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
            <p className="px-3 mb-1.5 text-xs font-medium text-muted-foreground">
              Active &amp; Recorded
            </p>
            <div className="space-y-2">
              {meetings.map((m) => {
                const active = activeMeetingId === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setActiveMeetingId(m.id)}
                    className={`w-full text-left rounded-lg border p-3 transition-colors cursor-pointer ${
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
                            : 'bg-muted text-muted-foreground'
                        }`}
                      >
                        <Video className="h-3 w-3" />
                        {m.status === 'live' ? 'LIVE' : 'RECORDED'}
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

        const handleCreateCustomTable = (e: React.FormEvent) => {
          e.preventDefault();
          if (!newBaseTableName.trim()) return;
          addBaseCustomTable(baseId, newBaseTableName);
          setNewBaseTableName('');
          setAddingBaseTable(false);
        };

        return (
          <div className="flex flex-col h-full overflow-hidden">
            {/* Contextual Header: Back to Files */}
            <div className="h-14 px-3 border-b border-sidebar-border flex items-center justify-between gap-2 shrink-0">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setActiveAssetId(null);
                  setBaseTableSearch('');
                  setAddingBaseTable(false);
                }}
                className="h-8 px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>All Files</span>
              </Button>
              <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                <Database className="h-3 w-3" />
                Base
              </span>
            </div>

            {/* Search Tables */}
            <div className="px-3 pt-3 pb-2 shrink-0">
              <div className="relative">
                <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={baseTableSearch}
                  onChange={(e) => setBaseTableSearch(e.target.value)}
                  placeholder="Search tables..."
                  className="w-full h-8 rounded-md border border-input bg-background pl-8 pr-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                />
              </div>
            </div>

            {/* Tables List */}
            <div className="flex-1 px-2.5 pb-20 overflow-y-auto">
              <div className="px-2 py-1.5 flex items-center justify-between text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
                <span>Tables</span>
                <span className="font-mono tabular-nums">{allTables.length}</span>
              </div>

              <div className="space-y-0.5">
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
                        className={`w-full h-8.5 flex items-center justify-between gap-2 rounded-md px-2.5 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.98] ${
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
                          className={`rounded px-1.5 py-0.2 text-[11px] font-mono tabular-nums shrink-0 ${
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

                {/* + New Table directly below the last table */}
                <div className="pt-1">
                  {addingBaseTable ? (
                    <form
                      onSubmit={handleCreateCustomTable}
                      className="rounded-md border border-border bg-card p-2 space-y-2"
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
                  ) : (
                    <button
                      type="button"
                      onClick={() => setAddingBaseTable(true)}
                      className="w-full h-8.5 flex items-center gap-2 rounded-md px-2.5 text-[13px] font-medium text-muted-foreground hover:text-foreground hover:bg-sidebar-accent transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.98]"
                    >
                      <Plus className="h-3.5 w-3.5 shrink-0" />
                      <span>New Table</span>
                    </button>
                  )}
                </div>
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
            <div className="mb-5">
              {canCreateInActiveSpace ? (
                <Menu.Root>
                  <Menu.Trigger
                    className={cn(
                      buttonVariants({ variant: 'default', size: 'md' }),
                      'w-full justify-center'
                    )}
                  >
                    <Plus className="h-4 w-4" />
                    <span>New</span>
                  </Menu.Trigger>
                  <Menu.Portal>
                    <Menu.Positioner sideOffset={6} align="start" className="z-50">
                      <Menu.Popup className="w-56 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                        {(
                          [
                            { type: 'doc', label: 'Document' },
                            { type: 'sheet', label: 'Spreadsheet' },
                            { type: 'slide', label: 'Presentation' },
                            { type: 'form', label: 'Form' },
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
                        <div className="my-1 border-t border-border" />
                        <Menu.Item
                          onClick={() => openBaseTemplateModal()}
                          className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                        >
                          <Database className="h-4 w-4 text-foreground/75" />
                          <span>Base</span>
                        </Menu.Item>
                      </Menu.Popup>
                    </Menu.Positioner>
                  </Menu.Portal>
                </Menu.Root>
              ) : (
                <Tooltip content="Read-only Space — contact a Space Manager or Admin to create files here">
                  <span className="block w-full">
                    <Button
                      type="button"
                      variant="outline"
                      size="md"
                      disabled
                      className="w-full justify-center"
                    >
                      <Lock className="h-3.5 w-3.5" />
                      <span>Read-only Space</span>
                    </Button>
                  </span>
                </Tooltip>
              )}
            </div>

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
                <Tooltip content="New Space">
                  <button
                    type="button"
                    onClick={() => setCreateSpaceOpen(true)}
                    aria-label="New Space"
                    className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-sidebar-accent transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </Tooltip>
              )}
            </div>
            <div className="space-y-0.5">
              {visibleSpaces.map((space) => {
                const active = selectedSpaceId === space.id;
                const assetCount = assets.filter(
                  (a) => a.spaceId === space.id && canViewAsset(currentUser, a, spaces, teams)
                ).length;
                return (
                  <button
                    key={space.id}
                    type="button"
                    onClick={() => {
                      setSelectedSpaceId(space.id);
                      setDriveSection('wiki');
                      setActiveAssetId(null);
                    }}
                    className={`w-full h-9 flex items-center justify-between gap-2 rounded-md px-3 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                      active
                        ? 'bg-primary/10 text-primary font-semibold'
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
        const triageCount = tasks.filter((t) => t.status === 'triage').length;
        const reportedByMeCount = tasks.filter((t) => t.reporterId === currentUser.id).length;
        const activePersonalTasks = tasks.filter(
          (t) =>
            t.issueType !== 'epic' &&
            t.status !== 'triage' &&
            t.status !== 'declined'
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
                <Tooltip content="Create new project">
                  <button
                    type="button"
                    onClick={() => {
                      setNewProjectOpen((o) => {
                        const next = !o;
                        if (next && projectTeamFilter !== 'all') {
                          setNewProjectTeamId(projectTeamFilter);
                        }
                        return next;
                      });
                    }}
                    aria-label="New Project"
                    className="text-xs font-medium text-muted-foreground hover:text-foreground inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-sidebar-accent transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>New</span>
                  </button>
                </Tooltip>
              </div>

              {teams.length > 1 && (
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

              {newProjectOpen && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!newProjectName.trim()) return;
                    const resolvedTeamId =
                      newProjectTeamId !== '__none__'
                        ? newProjectTeamId
                        : projectTeamFilter !== 'all'
                          ? projectTeamFilter
                          : undefined;
                    createProject({
                      name: newProjectName.trim(),
                      ownerTeamId: resolvedTeamId,
                    });
                    setNewProjectName('');
                    setNewProjectTeamId('__none__');
                    setNewProjectOpen(false);
                    setSelectedTaskId(null);
                  }}
                  className="mb-2.5 px-1 space-y-1.5"
                >
                  <input
                    type="text"
                    autoFocus
                    value={newProjectName}
                    onChange={(e) => setNewProjectName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        setNewProjectOpen(false);
                        setNewProjectName('');
                      }
                    }}
                    placeholder="Project name + Enter"
                    className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                  />
                  {teams.length > 0 && (
                    <Select
                      size="sm"
                      value={newProjectTeamId}
                      onValueChange={setNewProjectTeamId}
                      options={[
                        { value: '__none__', label: 'No Owner Team (Cross-functional)' },
                        ...teams.map((t): SelectOption => ({
                          value: t.id,
                          label: `Owner: ${t.name}`,
                        })),
                      ]}
                      aria-label="New project owner team"
                      className="w-full"
                    />
                  )}
                </form>
              )}

              <div className="space-y-0.5">
                {projects
                  .filter((p) => projectTeamFilter === 'all' || p.ownerTeamId === projectTeamFilter)
                  .map((proj) => {
                    const active = taskScope === 'project' && activeProjectId === proj.id;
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
                      <Tooltip
                        key={proj.id}
                        content={
                          ownerTeam
                            ? `Owned by ${ownerTeam.name} (@${ownerTeam.handle})`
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
                          className={`w-full h-9 flex items-center justify-between gap-2 rounded-md px-3 text-sm transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                            active
                              ? 'bg-primary/10 text-primary font-semibold'
                              : 'text-foreground hover:bg-sidebar-accent'
                          }`}
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            <span
                              className="h-2.5 w-2.5 rounded-full shrink-0"
                              style={{ backgroundColor: proj.color }}
                            />
                            <span className="rounded border border-border/80 bg-muted/60 px-1 py-0.2 text-[10px] font-mono font-semibold tracking-tight text-muted-foreground shrink-0">
                              {proj.key}
                            </span>
                            <span className="truncate">{proj.name}</span>
                          </span>
                          <span className="flex items-center gap-1.5 shrink-0">
                            {ownerTeam && (
                              <span className="text-[10px] font-mono text-muted-foreground/80 hidden sm:inline">
                                @{ownerTeam.handle}
                              </span>
                            )}
                            <span className="text-xs font-mono opacity-75 tabular-nums">
                              {openCount}
                            </span>
                          </span>
                        </button>
                      </Tooltip>
                    );
                  })}
              </div>
            </div>
          </div>
        );
      })()}

      {/* APPROVALS SIDEBAR */}
      {activeModule === 'approvals' && (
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
                  { id: 'pending', label: 'Pending My Approval', count: approvals.filter((a) => a.status === 'pending').length },
                  { id: 'approved', label: 'Approved', count: approvals.filter((a) => a.status === 'approved').length },
                  { id: 'rejected', label: 'Rejected', count: approvals.filter((a) => a.status === 'rejected').length },
                  { id: 'all', label: 'All Requests', count: approvals.length },
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setApprovalsFilter(f.id)}
                  className={`w-full h-9 flex items-center justify-between rounded-md px-3 text-sm transition-colors cursor-pointer ${
                    approvalsFilter === f.id
                      ? 'bg-primary/10 text-primary font-semibold'
                      : 'text-foreground hover:bg-sidebar-accent'
                  }`}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <Inbox className="h-4 w-4 opacity-75 shrink-0" />
                    <span className="truncate">{f.label}</span>
                  </span>
                  <span className="font-mono text-xs tabular-nums shrink-0">{f.count}</span>
                </button>
              ))}
            </div>

            <div className="rounded-lg border border-border bg-background/70 p-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <Database className="h-4 w-4 text-primary" />
                <span>Base Archive</span>
              </div>
              <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
                Every decision is synced to Chat cards and logged in Base.
              </p>
              <button
                type="button"
                onClick={() => openWorkspaceAsset('asset-base-1')}
                className="mt-2.5 text-xs font-semibold text-primary hover:underline cursor-pointer"
              >
                Open Archive in Base →
              </button>
            </div>
          </div>
        </div>
      )}

      {/* CONTACTS SIDEBAR */}
      {activeModule === 'contacts' && (
        <div className="flex flex-col h-full overflow-hidden">
          <div className="h-14 px-4 border-b border-sidebar-border flex items-center justify-between shrink-0">
            <h2 className="text-base font-semibold text-foreground">Contacts</h2>
          </div>

          <div className="flex-1 p-3 pb-20 overflow-y-auto">
            <p className="px-3 mb-1.5 text-xs font-medium text-muted-foreground">
              Directory
            </p>
            <div className="space-y-0.5 mb-5">
              {(
                [
                  { id: 'org', label: 'Org Chart', Icon: Building2 },
                  { id: 'teams', label: 'Teams', Icon: Users },
                  { id: 'groups', label: 'User Groups', Icon: UsersRound },
                  { id: 'external', label: 'External Contacts', Icon: Globe },
                ] as const
              ).map(({ id, label, Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setContactsTab(id)}
                  className={`w-full h-9 flex items-center gap-2.5 rounded-md px-3 text-sm transition-colors cursor-pointer ${
                    contactsTab === id
                      ? 'bg-primary/10 text-primary font-semibold'
                      : 'text-foreground hover:bg-sidebar-accent'
                  }`}
                >
                  <Icon className="h-4 w-4 opacity-75" />
                  <span>{label}</span>
                </button>
              ))}
            </div>

            {contactsTab === 'org' && (
              <>
                <p className="px-3 mb-1.5 text-xs font-medium text-muted-foreground">
                  Departments
                </p>
                <div className="space-y-0.5">
                  {departments.map((dept) => {
                    const isChild = Boolean(dept.parentId);
                    const isGrandChild = dept.parentId === 'dept-eng';
                    return (
                      <button
                        key={dept.id}
                        type="button"
                        onClick={() => setSelectedDepartmentId(dept.id)}
                        className={`w-full h-9 flex items-center justify-between rounded-md pr-3 text-sm transition-colors cursor-pointer ${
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
      )}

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
    </aside>
  );
};
