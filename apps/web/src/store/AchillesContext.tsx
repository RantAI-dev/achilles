import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  resolveApprovalRoute,
  seedWorkspaceDataSource,
  type WorkspaceDataSource,
  type WorkspaceSnapshot,
} from '../data/dataSource';
import {
  DEFAULT_PRIMARY_TIMEZONE,
  DEFAULT_SECONDARY_TIMEZONE,
  addDays,
  clampEventSlot,
  formatHour,
  formatShortDate,
  formatWorkingDaysLabel,
  getCompatDayIndex,
  getRoomConflicts,
  getTodayIso,
  getWeekDates,
  getWeekday,
  type SecondaryTimezoneId,
  type TimezoneId,
} from '../lib/schedule';
import {
  WORKSPACE_TODAY_ISO,
  addDaysIso,
  compareByDueDate,
  getTaskDateBucket,
  isTaskDueToday,
  isTaskOverdue,
  normalizeTaskDate,
} from '../lib/taskDates';
import {
  canAccessAdminConsole,
  canAgentRetrieveAssetInContext,
  canAiRetrieveAsset,
  canDecideApproval,
  canEditAsset,
  canEditInSpace,
  canInviteAgentToChannel,
  canManageAgent,
  canManageProject,
  canManageSpace,
  canMoveAsset,
  canShareAsset,
  canTriageProject,
  canViewAgent,
  canViewApproval,
  canViewAsset,
  canViewChannel,
  canViewCopilotSession,
  canViewEmail,
  canViewMeeting,
  canViewNotification,
  canViewProject,
  canViewSpace,
  checkAgentChannelCompatibility,
  getAllowedAgentVisibilities,
  getChannelUnreadCount,
  getCollaboratorIdsForGuest,
  getPersonaRoleBadge,
  isApprovalPendingForUser,
  isOrgAdmin,
  isTeamLead,
  isTeamMember,
} from '../lib/permissions';
import type {
  AgentAuditEntry,
  AgentAuditOutcome,
  AgentAuditSurface,
  AgentDefinition,
  AgentStatus,
  AiExcludedFolder,
  AiProviderMode,
  AppMode,
  ApprovalRequest,
  AuditLogEntry,
  BaseAccount,
  BaseAppLayout,
  BaseAutomationRule,
  BaseCustomApp,
  BaseCustomFieldDef,
  BaseCustomTable,
  BaseCustomTableColumn,
  BaseMilestone,
  BaseRecord,
  BaseStage,
  BaseTemplateDefinition,
  BaseTemplateId,
  BaseViewMode,
  CalendarEvent,
  CalendarLayer,
  CalendarViewMode,
  ChatChannel,
  ChatLinkPreview,
  ChatMessage,
  CopilotActionProposal,
  CopilotCitation,
  CopilotMessage,
  CopilotScope,
  CopilotSession,
  CreateAgentInput,
  CreateProjectInput,
  CreateSpaceInput,
  CreateTeamInput,
  DepartmentNode,
  DriveSection,
  EmailMessage,
  ExternalContact,
  InboxNotification,
  MailFolder,
  MeetingRecord,
  MeetingRoom,
  ModuleId,
  OrganizationCalendarSettings,
  PresenceStatus,
  SharedGuest,
  SpaceCreationPolicy,
  TaskActivityEntry,
  TaskIssueType,
  TaskItem,
  TaskPriority,
  TaskProject,
  TaskSourceType,
  TaskSprint,
  TaskStatus,
  Team,
  UpdateAgentInput,
  UpdateProjectInput,
  UpdateSpaceInput,
  UpdateTeamInput,
  UserGroup,
  UserProfile,
  WorkspaceAsset,
  WorkspaceAssetType,
  WorkspaceOrganization,
  WorkspaceSpace,
} from '../types/achilles';

export type DocsTab = 'requirements' | 'architecture';
export type AdminTab = 'dlp' | 'sso' | 'ai_gov' | 'audit' | 'teams';
export type ContactsTab = 'org' | 'teams' | 'groups' | 'external' | 'agents';
export type ApprovalsFilter = 'pending' | 'approved' | 'rejected' | 'all';
export type TasksFilter = 'all' | 'today' | 'upcoming' | 'overdue' | 'completed';
export type TaskScope = 'my' | 'project' | 'triage' | 'reported';
export type ChatFilter = 'all' | 'unread' | 'groups' | 'dms';
export type AgentsView = 'directory' | 'my-agents' | 'team-org' | 'audit';
export type AgentDetailTab = 'playground' | 'studio' | 'audit';

export interface ProjectDialogState {
  open: boolean;
  mode: 'create' | 'edit';
  projectId?: string;
}

export interface NavSnapshot {
  appMode: AppMode;
  docsTab: DocsTab;
  activeModule: ModuleId;
  activeChannelId: string;
  homeInConversation: boolean;
  activeAssetId: string | null;
  selectedSpaceId: string | null;
  driveSection: DriveSection;
  taskScope: TaskScope;
  activeProjectId: string;
  activeProjectScope: string | null;
  adminTab: AdminTab;
  contactsTab: ContactsTab;
  activeAgentId: string | null;
  activeAgentsView: AgentsView;
  activeAgentDetailTab: AgentDetailTab;
}

interface AchillesContextValue {
  // Shell & Theme
  darkMode: boolean;
  toggleDarkMode: () => void;
  appMode: AppMode;
  setAppMode: (mode: AppMode) => void;
  docsTab: DocsTab;
  setDocsTab: (tab: DocsTab) => void;
  openDocsSection: (tab: DocsTab, headingQuery?: string) => void;
  docsScrollQuery: string | null;
  clearDocsScrollQuery: () => void;

  activeModule: ModuleId;
  setActiveModule: (mod: ModuleId) => void;
  homeInConversation: boolean;
  setHomeInConversation: (v: boolean) => void;
  canGoBack: boolean;
  canGoForward: boolean;
  goBack: () => void;
  goForward: () => void;
  navExpanded: boolean;
  setNavExpanded: (expanded: boolean) => void;
  toggleNavExpanded: () => void;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  copilotOpen: boolean;
  setCopilotOpen: (open: boolean) => void;
  searchOpen: boolean;
  setSearchOpen: (open: boolean) => void;

  // Current User & Contacts & Organization Teams
  organization: WorkspaceOrganization;
  updateOrganizationCalendarSettings: (patch: Partial<OrganizationCalendarSettings>) => boolean;
  isDemoMode: boolean;
  currentUser: UserProfile;
  switchCurrentUser: (userId: string) => void;
  users: UserProfile[];
  setCurrentUserStatus: (status: PresenceStatus) => void;
  getUserById: (id: string) => UserProfile;
  departments: DepartmentNode[];
  groups: UserGroup[];
  teams: Team[];
  createTeam: (input: CreateTeamInput) => { team: Team; space?: WorkspaceSpace };
  updateTeam: (teamId: string, patch: UpdateTeamInput) => void;
  deleteTeam: (teamId: string) => void;
  spaceCreationPolicy: SpaceCreationPolicy;
  setSpaceCreationPolicy: (policy: SpaceCreationPolicy) => void;
  externalContacts: ExternalContact[];
  contactsTab: ContactsTab;
  setContactsTab: (tab: ContactsTab) => void;
  selectedDepartmentId: string;
  setSelectedDepartmentId: (id: string) => void;

  // Chat (Messenger)
  channels: ChatChannel[];
  activeChannelId: string;
  setActiveChannelId: (id: string) => void;
  messages: ChatMessage[];
  chatFilter: ChatFilter;
  setChatFilter: (filter: ChatFilter) => void;
  createGroupOpen: boolean;
  setCreateGroupOpen: (open: boolean) => void;
  createGroupPreselectedUserIds: string[];
  openCreateGroupModal: (preselectedUserIds?: string[]) => void;
  startDmOpen: boolean;
  setStartDmOpen: (open: boolean) => void;
  openStartDmModal: () => void;
  addMembersOpen: boolean;
  setAddMembersOpen: (open: boolean) => void;
  createGroupChat: (input: {
    name: string;
    description?: string;
    memberIds: string[];
    isPrivate?: boolean;
    deptSynced?: boolean;
  }) => void;
  addMembersToChannel: (channelId: string, memberIds: string[]) => void;
  sendMessage: (
    channelId: string,
    content: string,
    urgent?: boolean,
    linkPreview?: ChatLinkPreview
  ) => void;
  toggleReaction: (messageId: string, emoji: string) => void;
  convertMessageToTask: (messageId: string) => void;
  openDmWithUser: (userId: string) => void;

  // Mail
  emails: EmailMessage[];
  mailFolder: MailFolder;
  setMailFolder: (folder: MailFolder) => void;
  activeEmailId: string | null;
  setActiveEmailId: (id: string | null) => void;
  composeMailOpen: boolean;
  setComposeMailOpen: (open: boolean) => void;
  composeMailTo: string;
  composeMailSubject: string;
  openComposeMail: (toEmail?: string, subject?: string) => void;
  sendEmail: (input: { to: string; subject: string; body: string }) => void;
  replyToEmail: (emailId: string, body: string) => void;
  toggleStarEmail: (emailId: string) => void;
  archiveEmail: (emailId: string) => void;
  markEmailRead: (emailId: string, unread?: boolean) => void;
  convertEmailToTask: (emailId: string) => void;
  shareEmailToChat: (emailId: string, targetChannelId?: string) => void;

  // Calendar
  calendarLayers: Record<CalendarLayer, boolean>;
  toggleCalendarLayer: (layer: CalendarLayer) => void;
  calendarEvents: CalendarEvent[];
  meetingRooms: MeetingRoom[];
  calendarSelectedDate: string;
  setCalendarSelectedDate: (iso: string) => void;
  calendarViewMode: CalendarViewMode;
  setCalendarViewMode: (mode: CalendarViewMode) => void;
  calendarShowNonWorkingDays: boolean;
  setCalendarShowNonWorkingDays: (v: boolean) => void;
  createEventPrefill: { date?: string; startHour?: number; roomId?: string } | null;
  openCreateEventModal: (prefill?: { date?: string; startHour?: number; roomId?: string }) => void;
  createEventModalOpen: boolean;
  setCreateEventModalOpen: (open: boolean) => void;
  addCalendarEvent: (
    ev: Omit<CalendarEvent, 'id' | 'date' | 'dayIndex'> & {
      date?: string;
      dayIndex?: number;
      roomId?: string;
    },
    options?: { skipToast?: boolean }
  ) => boolean;
  primaryTimezone: TimezoneId;
  setPrimaryTimezone: (tz: TimezoneId) => void;
  secondaryTimezone: SecondaryTimezoneId;
  setSecondaryTimezone: (tz: SecondaryTimezoneId) => void;

  // Meetings
  meetings: MeetingRecord[];
  activeMeetingId: string;
  setActiveMeetingId: (id: string) => void;
  createMeetingModalOpen: boolean;
  setCreateMeetingModalOpen: (open: boolean) => void;
  createMeeting: (input: {
    title: string;
    status: 'live' | 'upcoming';
    timeLabel: string;
    participantIds: string[];
    agendaNotes?: string;
    addToCalendar?: boolean;
    date?: string;
    dayIndex?: number;
    startHour?: number;
  }) => MeetingRecord | null;
  startMeeting: (meetingId: string) => void;
  endMeeting: (meetingId: string) => void;
  pushMeetingActionToTasks: (meetingId: string, actionItemId: string) => void;

  // Workspace & Spaces
  assets: WorkspaceAsset[];
  spaces: WorkspaceSpace[];
  selectedSpaceId: string | null;
  setSelectedSpaceId: (spaceId: string | null) => void;
  createSpace: (input: CreateSpaceInput) => WorkspaceSpace;
  updateSpace: (spaceId: string, patch: UpdateSpaceInput) => void;
  deleteSpace: (spaceId: string, fallbackSpaceId?: string) => void;
  moveAssetToSpace: (assetId: string, targetSpaceId: string | null) => void;
  activeAssetId: string | null;
  setActiveAssetId: (id: string | null) => void;
  openWorkspaceAsset: (assetId: string) => void;
  workspaceTypeFilter: WorkspaceAssetType | 'all';
  setWorkspaceTypeFilter: (t: WorkspaceAssetType | 'all') => void;
  driveSection: DriveSection;
  setDriveSection: (s: DriveSection) => void;
  selectedWikiSpace: string | null;
  setSelectedWikiSpace: (space: string | null) => void;
  createWorkspaceAsset: (
    type: WorkspaceAssetType,
    customTitle?: string,
    options?: { backingBaseId?: string; skipToast?: boolean; spaceId?: string }
  ) => void;
  toggleStarAsset: (assetId: string) => void;
  setAssetProjects: (assetId: string, projectIds: string[]) => void;
  toggleAssetProject: (assetId: string, projectId: string) => void;
  shareModalAssetId: string | null;
  setShareModalAssetId: (id: string | null) => void;
  updateAssetSharing: (
    assetId: string,
    patch: Partial<Pick<WorkspaceAsset, 'linkAccess' | 'disableDownload' | 'linkExpiryDays'>>
  ) => void;
  addGuestToAsset: (assetId: string, guest: SharedGuest) => void;

  // Base Records, Relational Tables & App Studio
  baseRecords: BaseRecord[];
  baseAccounts: BaseAccount[];
  addBaseAccount: (input: {
    baseAssetId: string;
    name: string;
    segment?: BaseAccount['segment'];
    arr?: number;
    ownerId?: string;
    health?: BaseAccount['health'];
    region?: string;
  }) => string;
  updateBaseAccountHealth: (accountId: string, health: BaseAccount['health']) => void;
  updateBaseAccount: (accountId: string, patch: Partial<Omit<BaseAccount, 'id'>>) => void;
  baseMilestones: BaseMilestone[];
  addBaseMilestone: (input: {
    baseAssetId: string;
    recordId: string;
    title: string;
    ownerId?: string;
    dueDate?: string;
    status?: BaseMilestone['status'];
  }) => string;
  updateBaseMilestoneStatus: (milestoneId: string, status: BaseMilestone['status']) => void;
  updateBaseMilestone: (milestoneId: string, patch: Partial<Omit<BaseMilestone, 'id'>>) => void;
  updateBaseRecord: (recordId: string, patch: Partial<Omit<BaseRecord, 'id'>>) => void;
  deleteBaseRecords: (recordIds: string[]) => void;
  baseCustomFields: BaseCustomFieldDef[];
  addBaseCustomField: (
    baseAssetId: string,
    name: string,
    type: BaseCustomFieldDef['type'],
    options?: string[]
  ) => void;
  updateBaseRecordCustomField: (recordId: string, fieldId: string, value: string) => void;
  activeBaseTableId: string;
  setActiveBaseTableId: (tableId: string) => void;
  activeBaseViewMode: BaseViewMode;
  setActiveBaseViewMode: (mode: BaseViewMode) => void;
  baseCustomTables: BaseCustomTable[];
  addBaseCustomTable: (baseAssetId: string, name: string) => BaseCustomTable | null;
  addBaseCustomTableRow: (tableId: string, initialTitle?: string) => void;
  updateBaseCustomTableCell: (tableId: string, rowId: string, colKey: string, value: string) => void;
  deleteBaseCustomTableRows: (tableId: string, rowIds: string[]) => void;
  addBaseCustomTableColumn: (
    tableId: string,
    label: string,
    type: BaseCustomTableColumn['type'],
    options?: string[]
  ) => void;
  baseApps: BaseCustomApp[];
  createBaseAppFromPrompt: (baseAssetId: string, prompt: string) => BaseCustomApp | null;
  updateBaseApp: (appId: string, patch: Partial<Omit<BaseCustomApp, 'id'>>) => void;
  toggleBaseAppPublish: (appId: string) => void;
  baseAutomations: BaseAutomationRule[];
  addBaseAutomation: (
    input: Omit<BaseAutomationRule, 'id' | 'executions' | 'lastTriggered'>
  ) => BaseAutomationRule | null;
  toggleBaseAutomation: (ruleId: string, enabled?: boolean) => void;
  runBaseAutomation: (ruleId: string, triggerRecord?: BaseRecord) => void;
  baseTemplateModalOpen: boolean;
  setBaseTemplateModalOpen: (open: boolean) => void;
  openBaseTemplateModal: () => void;
  createBaseFromTemplate: (
    template: BaseTemplateId,
    customTitle?: string,
    options?: { spaceId?: string }
  ) => void;
  updateBaseRecordStage: (recordId: string, stage: BaseStage) => void;
  runAiFillOnBase: (tableId: string) => void;
  addBaseRecord: (
    tableId: string,
    title: string,
    department: string,
    options?: {
      accountId?: string;
      priority?: BaseRecord['priority'];
      stage?: BaseStage;
      budget?: number;
      notes?: string;
      targetDate?: string;
      ownerId?: string;
      position?: 'start' | 'end';
    }
  ) => string;

  // Tasks, Projects & Agile Sprints
  createIssueModalOpen: boolean;
  setCreateIssueModalOpen: (open: boolean) => void;
  activeProjectScope: string | null;
  setActiveProjectScope: (projectId: string | null) => void;
  projectDialogState: ProjectDialogState;
  openCreateProjectDialog: () => void;
  openEditProjectDialog: (projectId: string) => void;
  closeProjectDialog: () => void;
  tasks: TaskItem[];
  projects: TaskProject[];
  sprints: TaskSprint[];
  startSprint: (sprintId: string) => void;
  completeSprint: (sprintId: string) => void;
  createSprint: (projectId: string, name: string, goal?: string) => void;
  toggleTaskSubtask: (taskId: string, subtaskId: string) => void;
  addTaskSubtask: (taskId: string, title: string) => void;
  addTaskComment: (taskId: string, content: string) => void;
  taskScope: TaskScope;
  setTaskScope: (scope: TaskScope) => void;
  activeProjectId: string;
  setActiveProjectId: (id: string) => void;
  selectedTaskId: string | null;
  setSelectedTaskId: (id: string | null) => void;
  tasksFilter: TasksFilter;
  setTasksFilter: (f: TasksFilter) => void;
  tasksSourceFilter: TaskSourceType | 'all';
  setTasksSourceFilter: (s: TaskSourceType | 'all') => void;
  toggleTask: (taskId: string) => void;
  updateTask: (taskId: string, patch: Partial<Omit<TaskItem, 'id'>>) => void;
  createProject: (input: CreateProjectInput) => TaskProject | null;
  updateProject: (projectId: string, patch: UpdateProjectInput) => void;
  addTask: (input: {
    title: string;
    issueType?: TaskIssueType;
    dueDate?: string;
    startDate?: string;
    priority?: TaskPriority;
    status?: TaskStatus;
    storyPoints?: number;
    labels?: string[];
    sprintId?: string;
    epicId?: string;
    blockedByKey?: string;
    reporterId?: string;
    projectId?: string;
    assigneeId?: string;
    notes?: string;
    sourceType?: TaskSourceType;
    sourceLabel?: string;
    sourceModule?: ModuleId;
    sourceEntityId?: string;
  }) => string;
  reportIssue: (input: {
    title: string;
    projectId?: string;
    issueType?: TaskIssueType;
    priority?: TaskPriority;
    dueDate?: string;
    stepsToReproduce?: string;
    environment?: string;
    notes?: string;
    sourceType?: TaskSourceType;
    sourceLabel?: string;
    sourceModule?: ModuleId;
    sourceEntityId?: string;
    reporterId?: string;
    assigneeId?: string;
  }) => TaskItem;
  acceptTriageIssue: (
    taskId: string,
    opts: {
      destination: 'backlog' | 'sprint';
      projectId: string;
      assigneeId: string;
      priority?: TaskPriority;
      dueDate?: string;
    }
  ) => void;
  declineTriageIssue: (
    taskId: string,
    decision: 'declined' | 'duplicate',
    reason?: string
  ) => void;

  // Approvals
  approvals: ApprovalRequest[];
  approvalsFilter: ApprovalsFilter;
  setApprovalsFilter: (f: ApprovalsFilter) => void;
  selectedApprovalId: string;
  setSelectedApprovalId: (id: string) => void;
  createApprovalModalOpen: boolean;
  setCreateApprovalModalOpen: (open: boolean) => void;
  decideApproval: (approvalId: string, decision: 'approved' | 'rejected', note?: string) => void;
  createApprovalRequest: (input: {
    title: string;
    category: ApprovalRequest['category'];
    amount?: string;
    summary: string;
  }) => ApprovalRequest | null;

  // Admin & Enterprise Security
  adminTab: AdminTab;
  setAdminTab: (tab: AdminTab) => void;
  watermarkEnabled: boolean;
  setWatermarkEnabled: (enabled: boolean) => void;
  dlpBlockDownload: boolean;
  setDlpBlockDownload: (blocked: boolean) => void;
  dlpBlockCopy: boolean;
  setDlpBlockCopy: (blocked: boolean) => void;
  aiProvider: AiProviderMode;
  setAiProvider: (mode: AiProviderMode) => void;
  aiExcludedFolders: AiExcludedFolder[];
  toggleAiExcludedFolder: (folderId: string) => void;
  auditLogs: AuditLogEntry[];

  // Inbox Notifications & DND
  notifications: InboxNotification[];
  markNotificationRead: (id: string) => void;
  markAllNotificationsRead: () => void;
  dndEnabled: boolean;
  toggleDnd: () => void;

  // Copilot
  copilotSessions: CopilotSession[];
  activeCopilotSessionId: string;
  copilotDockPosition: 'bottom' | 'right';
  setCopilotDockPosition: (pos: 'bottom' | 'right') => void;
  copilotScope: CopilotScope;
  setCopilotScope: (scope: CopilotScope) => void;
  copilotFocusTick: number;
  triggerCopilotFocus: () => void;
  selectCopilotSession: (id: string) => void;
  startNewCopilotSession: () => void;
  deleteCopilotSession: (id: string) => void;
  copilotMessages: CopilotMessage[];
  sendCopilotPrompt: (prompt: string, scope?: CopilotScope) => void;
  confirmCopilotAction: (messageId: string) => void;
  dismissCopilotAction: (messageId: string) => void;
  summarizeActiveChatThread: () => void;

  // Agents
  agents: AgentDefinition[];
  activeAgentId: string | null;
  setActiveAgentId: (id: string | null) => void;
  activeAgentsView: AgentsView;
  setActiveAgentsView: (view: AgentsView) => void;
  activeAgentDetailTab: AgentDetailTab;
  setActiveAgentDetailTab: (tab: AgentDetailTab) => void;
  homeSelectedAgentId: string | null;
  setHomeSelectedAgentId: (id: string | null) => void;
  agentAuditLogs: AgentAuditEntry[];
  agentPlaygroundMessages: Record<string, CopilotMessage[]>;
  agentDialogOpen: boolean;
  setAgentDialogOpen: (open: boolean) => void;
  createAgent: (input: CreateAgentInput) => AgentDefinition | null;
  updateAgent: (agentId: string, patch: UpdateAgentInput) => boolean;
  deleteAgent: (agentId: string) => boolean;
  toggleAgentStatus: (agentId: string) => boolean;
  openAgent: (agentId: string, tab?: AgentDetailTab) => void;
  openAgentsDirectory: (view?: AgentsView) => void;
  inviteAgentToChannel: (channelId: string, agentId: string) => { ok: boolean; message: string };
  removeAgentFromChannel: (channelId: string, agentId: string) => void;
  openOrCreateAgentDm: (agentId: string) => void;
  invokeAgentPrompt: (params: {
    agentId: string;
    prompt: string;
    surface: AgentAuditSurface;
    channelId?: string;
    skipUserMessage?: boolean;
  }) => void;
  confirmPlaygroundAgentAction: (agentId: string, messageId: string) => void;
  dismissPlaygroundAgentAction: (agentId: string, messageId: string) => void;
  confirmChatAgentAction: (messageId: string) => void;
  dismissChatAgentAction: (messageId: string) => void;

  // Navigation & Toasts
  navigateToEntity: (module: ModuleId, entityId?: string) => void;
  showToast: (title: string, description?: string, tone?: 'info' | 'success' | 'ai') => void;

  // Badges
  pendingApprovalsCount: number;
  openTasksCount: number;
  unreadChatCount: number;
  unreadMailCount: number;
}

const AchillesContext = createContext<AchillesContextValue | null>(null);

let uniqueIdCounter = 0;
function createUniqueId(prefix: string): string {
  uniqueIdCounter = (uniqueIdCounter + 1) % 1_000_000;
  const rand = Math.random().toString(36).slice(2, 6);
  return `${prefix}-${Date.now()}-${uniqueIdCounter}-${rand}`;
}

function nowTimeStr() {
  const d = new Date();
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

function buildTemplateRecords(
  templateDef: BaseTemplateDefinition | undefined,
  tableId: string,
  fallbackOwnerId: string,
  validUserIds: Set<string>
): BaseRecord[] {
  const ts = `${Date.now()}-${(uniqueIdCounter = (uniqueIdCounter + 1) % 1_000_000)}`;
  if (!templateDef || templateDef.records.length === 0) {
    return [
      {
        id: `rec-${ts}-1`,
        tableId,
        title: 'Sample Item 1',
        ownerId: fallbackOwnerId,
        department: 'Product',
        stage: 'Backlog',
        priority: 'P1',
        budget: 0,
        targetDate: '2026-12-10',
        notes: 'Click to edit details, assign owners, or run Copilot AI Fill.',
        aiFieldSummary: '',
        aiFilled: false,
      },
    ];
  }

  return templateDef.records.map((rec, idx) => ({
    id: `rec-${ts}-${idx + 1}`,
    tableId,
    title: rec.title,
    ownerId: rec.ownerId && validUserIds.has(rec.ownerId) ? rec.ownerId : fallbackOwnerId,
    department: rec.department,
    stage: rec.stage,
    priority: rec.priority,
    budget: rec.budget,
    targetDate: rec.targetDate,
    notes: rec.notes,
    aiFieldSummary: rec.aiFieldSummary,
    aiFilled: rec.aiFilled,
    ...(typeof rec.score === 'number' ? { score: rec.score } : {}),
  }));
}

const MAX_NAV_HISTORY = 50;

function snapshotsEqual(a: NavSnapshot, b: NavSnapshot): boolean {
  return (
    a.appMode === b.appMode &&
    a.docsTab === b.docsTab &&
    a.activeModule === b.activeModule &&
    a.activeChannelId === b.activeChannelId &&
    a.homeInConversation === b.homeInConversation &&
    a.activeAssetId === b.activeAssetId &&
    a.selectedSpaceId === b.selectedSpaceId &&
    a.driveSection === b.driveSection &&
    a.taskScope === b.taskScope &&
    a.activeProjectId === b.activeProjectId &&
    a.activeProjectScope === b.activeProjectScope &&
    a.adminTab === b.adminTab &&
    a.contactsTab === b.contactsTab &&
    a.activeAgentId === b.activeAgentId &&
    a.activeAgentsView === b.activeAgentsView &&
    a.activeAgentDetailTab === b.activeAgentDetailTab
  );
}

export const AchillesProvider: React.FC<{
  children: React.ReactNode;
  dataSource?: WorkspaceDataSource;
}> = ({ children, dataSource = seedWorkspaceDataSource }) => {
  const snapshotRef = useRef<{ sourceId: string; snapshot: WorkspaceSnapshot } | null>(null);
  if (!snapshotRef.current || snapshotRef.current.sourceId !== dataSource.id) {
    snapshotRef.current = {
      sourceId: dataSource.id,
      snapshot: dataSource.loadInitialSnapshot(),
    };
  }
  const initialSnapshot = snapshotRef.current.snapshot;
  const isDemoMode = dataSource.mode === 'demo';
  const initialUserId = initialSnapshot.defaultUserId || initialSnapshot.users[0]?.id || '';
  const initialUser =
    initialSnapshot.users.find((u) => u.id === initialUserId) ?? initialSnapshot.users[0];

  const [darkMode, setDarkMode] = useState(false);
  const [appMode, setAppMode] = useState<AppMode>('prototype');
  const [docsTab, setDocsTab] = useState<DocsTab>('requirements');
  const [docsScrollQuery, setDocsScrollQuery] = useState<string | null>(null);

  const [activeModule, setActiveModuleState] = useState<ModuleId>('home');
  const [homeInConversation, setHomeInConversation] = useState(false);
  const [navExpanded, setNavExpanded] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [copilotOpen, setCopilotOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);

  const [organization, setOrganization] = useState<WorkspaceOrganization>(initialSnapshot.organization);
  const [users, setUsers] = useState<UserProfile[]>(initialSnapshot.users);
  const [currentUserId, setCurrentUserId] = useState<string>(initialUserId);
  const [departments] = useState<DepartmentNode[]>(initialSnapshot.departments);
  const [groups] = useState<UserGroup[]>(initialSnapshot.groups);
  const [externalContacts] = useState<ExternalContact[]>(initialSnapshot.externalContacts);
  const [spaceCreationPolicy, setSpaceCreationPolicyState] =
    useState<SpaceCreationPolicy>('admins_and_leads');
  const [contactsTab, setContactsTab] = useState<ContactsTab>('org');
  const [selectedDepartmentId, setSelectedDepartmentId] = useState<string>(
    initialSnapshot.departments[0]?.id ?? ''
  );

  const [channels, setChannels] = useState<ChatChannel[]>(initialSnapshot.channels);
  const [activeChannelId, setActiveChannelIdState] = useState<string>(() => {
    if (!initialUser) return initialSnapshot.channels[0]?.id ?? '';
    return (
      initialSnapshot.channels.find(
        (c) => c.kind === 'channel' && canViewChannel(initialUser, c)
      )?.id ??
      initialSnapshot.channels.find((c) => canViewChannel(initialUser, c))?.id ??
      initialSnapshot.channels[0]?.id ??
      ''
    );
  });
  const [messages, setMessages] = useState<ChatMessage[]>(initialSnapshot.messages);
  const [chatFilter, setChatFilter] = useState<ChatFilter>('all');
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [createGroupPreselectedUserIds, setCreateGroupPreselectedUserIds] = useState<string[]>([]);
  const [startDmOpen, setStartDmOpen] = useState(false);
  const [addMembersOpen, setAddMembersOpen] = useState(false);

  const [emails, setEmails] = useState<EmailMessage[]>(initialSnapshot.emails);
  const [mailFolder, setMailFolderState] = useState<MailFolder>('inbox');
  const [activeEmailId, setActiveEmailIdState] = useState<string | null>(() => {
    if (!initialUser) return initialSnapshot.emails[0]?.id ?? null;
    return (
      initialSnapshot.emails.find((e) => canViewEmail(initialUser, e))?.id ??
      initialSnapshot.emails[0]?.id ??
      null
    );
  });
  const [composeMailOpen, setComposeMailOpen] = useState(false);
  const [composeMailTo, setComposeMailTo] = useState('');
  const [composeMailSubject, setComposeMailSubject] = useState('');

  const [calendarLayers, setCalendarLayers] = useState<Record<CalendarLayer, boolean>>({
    personal: true,
    team: true,
    rooms: true,
  });
  const [calendarEvents, setCalendarEvents] = useState<CalendarEvent[]>(
    initialSnapshot.calendarEvents
  );
  const [meetingRooms] = useState<MeetingRoom[]>(initialSnapshot.meetingRooms);
  const [calendarSelectedDate, setCalendarSelectedDate] = useState<string>(() => getTodayIso());
  const [calendarViewMode, setCalendarViewMode] = useState<CalendarViewMode>('week');
  const [calendarShowNonWorkingDays, setCalendarShowNonWorkingDays] = useState<boolean>(false);
  const [createEventPrefill, setCreateEventPrefill] = useState<{
    date?: string;
    startHour?: number;
    roomId?: string;
  } | null>(null);
  const [createEventModalOpen, setCreateEventModalOpenState] = useState<boolean>(false);
  const setCreateEventModalOpen = useCallback((open: boolean) => {
    setCreateEventModalOpenState(open);
    if (!open) {
      setCreateEventPrefill(null);
    }
  }, []);
  const openCreateEventModal = useCallback(
    (prefill?: { date?: string; startHour?: number; roomId?: string }) => {
      setCreateEventPrefill(prefill ?? null);
      setCreateEventModalOpenState(true);
    },
    []
  );
  const [primaryTimezone, setPrimaryTimezoneState] = useState<TimezoneId>(DEFAULT_PRIMARY_TIMEZONE);
  const [secondaryTimezone, setSecondaryTimezone] = useState<SecondaryTimezoneId>(
    DEFAULT_SECONDARY_TIMEZONE
  );
  const setPrimaryTimezone = useCallback((tz: TimezoneId) => {
    setPrimaryTimezoneState(tz);
    setSecondaryTimezone((prev) => (prev === tz ? 'none' : prev));
  }, []);

  const [meetings, setMeetings] = useState<MeetingRecord[]>(initialSnapshot.meetings);
  const [activeMeetingId, setActiveMeetingId] = useState<string>(() => {
    if (!initialUser) return initialSnapshot.meetings[0]?.id ?? '';
    return (
      initialSnapshot.meetings.find((m) => canViewMeeting(initialUser, m))?.id ??
      initialSnapshot.meetings[0]?.id ??
      ''
    );
  });
  const [createMeetingModalOpen, setCreateMeetingModalOpen] = useState<boolean>(false);

  const [teams, setTeams] = useState<Team[]>(initialSnapshot.teams);
  const [spaces, setSpaces] = useState<WorkspaceSpace[]>(initialSnapshot.spaces);
  const [assets, setAssets] = useState<WorkspaceAsset[]>(initialSnapshot.assets);
  const [activeAssetId, setActiveAssetId] = useState<string | null>(null);
  const [workspaceTypeFilter, setWorkspaceTypeFilter] = useState<WorkspaceAssetType | 'all'>('all');
  const [driveSection, setDriveSection] = useState<DriveSection>('all');
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null);
  const [shareModalAssetId, setShareModalAssetIdState] = useState<string | null>(null);

  const selectedWikiSpace = useMemo(
    () => (selectedSpaceId ? spaces.find((s) => s.id === selectedSpaceId)?.name ?? null : null),
    [selectedSpaceId, spaces]
  );

  const setSelectedWikiSpace = useCallback(
    (spaceNameOrId: string | null) => {
      if (!spaceNameOrId) {
        setSelectedSpaceId(null);
        return;
      }
      const matched = spaces.find(
        (s) => s.id === spaceNameOrId || s.name.toLowerCase() === spaceNameOrId.toLowerCase()
      );
      setSelectedSpaceId(matched ? matched.id : null);
    },
    [spaces]
  );

  const [baseRecords, setBaseRecords] = useState<BaseRecord[]>(initialSnapshot.baseRecords);
  const [baseAccounts, setBaseAccounts] = useState<BaseAccount[]>(initialSnapshot.baseAccounts);
  const [baseMilestones, setBaseMilestones] = useState<BaseMilestone[]>(
    initialSnapshot.baseMilestones
  );
  const [baseCustomFields, setBaseCustomFields] = useState<BaseCustomFieldDef[]>([]);
  const [activeBaseTableId, setActiveBaseTableId] = useState<string>('initiatives');
  const [activeBaseViewMode, setActiveBaseViewMode] = useState<BaseViewMode>('table');
  const [baseCustomTables, setBaseCustomTables] = useState<BaseCustomTable[]>(
    initialSnapshot.baseCustomTables
  );
  const [baseApps, setBaseApps] = useState<BaseCustomApp[]>(initialSnapshot.baseApps);
  const [baseAutomations, setBaseAutomations] = useState<BaseAutomationRule[]>(
    initialSnapshot.baseAutomations
  );
  const [baseTemplates] = useState<BaseTemplateDefinition[]>(initialSnapshot.baseTemplates);
  const [baseTemplateModalOpen, setBaseTemplateModalOpen] = useState(false);

  useEffect(() => {
    setActiveBaseTableId('initiatives');
    setActiveBaseViewMode('table');
  }, [activeAssetId]);

  const [tasks, setTasks] = useState<TaskItem[]>(initialSnapshot.tasks);
  const [projects, setProjects] = useState<TaskProject[]>(initialSnapshot.projects);
  const [sprints, setSprints] = useState<TaskSprint[]>(initialSnapshot.sprints);
  const [createIssueModalOpen, setCreateIssueModalOpen] = useState<boolean>(false);
  const [taskScope, setTaskScope] = useState<TaskScope>('my');
  const [activeProjectId, setActiveProjectId] = useState<string>(() => {
    if (!initialUser) return initialSnapshot.projects[0]?.id ?? '';
    return (
      initialSnapshot.projects.find(
        (p) => p.status !== 'archived' && canViewProject(initialUser, p, initialSnapshot.teams)
      )?.id ??
      initialSnapshot.projects[0]?.id ??
      ''
    );
  });
  const [activeProjectScope, setActiveProjectScopeState] = useState<string | null>(null);
  const [projectDialogState, setProjectDialogState] = useState<ProjectDialogState>({
    open: false,
    mode: 'create',
  });
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [tasksFilter, setTasksFilter] = useState<TasksFilter>('today');
  const [tasksSourceFilter, setTasksSourceFilter] = useState<TaskSourceType | 'all'>('all');

  const [approvals, setApprovals] = useState<ApprovalRequest[]>(initialSnapshot.approvals);
  const [approvalsFilter, setApprovalsFilter] = useState<ApprovalsFilter>('pending');
  const [selectedApprovalId, setSelectedApprovalId] = useState<string>(() => {
    if (!initialUser) return initialSnapshot.approvals[0]?.id ?? '';
    return (
      initialSnapshot.approvals.find((a) => canViewApproval(initialUser, a))?.id ??
      initialSnapshot.approvals[0]?.id ??
      ''
    );
  });
  const [createApprovalModalOpen, setCreateApprovalModalOpen] = useState<boolean>(false);

  const [adminTab, setAdminTab] = useState<AdminTab>('dlp');
  const [watermarkEnabled, setWatermarkEnabledState] = useState<boolean>(false);
  const [dlpBlockDownload, setDlpBlockDownload] = useState<boolean>(true);
  const [dlpBlockCopy, setDlpBlockCopy] = useState<boolean>(false);
  const [aiProvider, setAiProviderState] = useState<AiProviderMode>('managed_cloud');
  const [aiExcludedFolders, setAiExcludedFolders] = useState<AiExcludedFolder[]>(
    initialSnapshot.aiExcludedFolders
  );
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>(initialSnapshot.auditLogs);

  const [notifications, setNotifications] = useState<InboxNotification[]>(
    initialSnapshot.notifications
  );
  const [dndEnabled, setDndEnabled] = useState<boolean>(false);

  const [copilotSessions, setCopilotSessions] = useState<CopilotSession[]>(
    initialSnapshot.copilotSessions
  );
  const [activeCopilotSessionId, setActiveCopilotSessionId] = useState<string>(
    initialSnapshot.copilotSessions[0]?.id ?? ''
  );
  const [copilotDockPosition, setCopilotDockPosition] = useState<'bottom' | 'right'>('bottom');
  const [copilotScope, setCopilotScope] = useState<CopilotScope>('all');
  const [copilotFocusTick, setCopilotFocusTick] = useState<number>(0);

  // Agents state
  const [agents, setAgents] = useState<AgentDefinition[]>(initialSnapshot.agents);
  const [activeAgentId, setActiveAgentId] = useState<string | null>(null);
  const [activeAgentsView, setActiveAgentsView] = useState<AgentsView>('directory');
  const [activeAgentDetailTab, setActiveAgentDetailTab] = useState<AgentDetailTab>('playground');
  const [homeSelectedAgentId, setHomeSelectedAgentId] = useState<string | null>(null);
  const [agentAuditLogs, setAgentAuditLogs] = useState<AgentAuditEntry[]>(
    initialSnapshot.agentAuditLogs
  );
  const [agentPlaygroundMessages, setAgentPlaygroundMessages] = useState<
    Record<string, CopilotMessage[]>
  >({});
  const [agentDialogOpen, setAgentDialogOpen] = useState<boolean>(false);

  const triggerCopilotFocus = useCallback(() => {
    setCopilotFocusTick((n) => n + 1);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }, [darkMode]);

  const showToast = useCallback((title: string, description?: string, tone: 'info' | 'success' | 'ai' = 'success') => {
    if (tone === 'success') {
      toast.success(title, description ? { description } : undefined);
    } else if (tone === 'info') {
      toast.info(title, description ? { description } : undefined);
    } else {
      toast(title, description ? { description } : undefined);
    }
  }, []);

  const appendAudit = useCallback(
    (
      category: AuditLogEntry['category'],
      action: string,
      target: string,
      detail: string,
      status: AuditLogEntry['status'] = 'RECORDED',
      actorOverrideId?: string
    ) => {
      const entry: AuditLogEntry = {
        id: createUniqueId('aud'),
        timestamp: new Date().toLocaleTimeString('en-GB', { hour12: false }),
        actorId: actorOverrideId ?? currentUserId,
        category,
        action,
        target,
        status,
        detail,
      };
      setAuditLogs((prev) => [entry, ...prev]);
    },
    [currentUserId]
  );

  const currentUser = useMemo(
    () => users.find((u) => u.id === currentUserId) ?? users[0],
    [users, currentUserId]
  );

  const getUserById = useCallback(
    (id: string) => users.find((u) => u.id === id) ?? users[0],
    [users]
  );

  const toggleDarkMode = useCallback(() => setDarkMode((d) => !d), []);
  const toggleNavExpanded = useCallback(() => setNavExpanded((prev) => !prev), []);

  const setActiveModule = useCallback(
    (mod: ModuleId) => {
      setAppMode('prototype');
      if (mod === 'admin' && !canAccessAdminConsole(currentUser)) {
        appendAudit(
          'PERMISSION',
          'ADMIN_ROUTE_DENIED',
          'Admin Console',
          `${currentUser.name} attempted to access Admin Console without owner/admin role.`,
          'BLOCKED'
        );
        showToast(
          'Admin Console restricted',
          'Only workspace Owners and Admins can access Organization & Security controls.',
          'info'
        );
        setActiveModuleState('home');
        return;
      }
      setActiveModuleState(mod);
    },
    [currentUser, appendAudit, showToast]
  );

  const openDocsSection = useCallback((tab: DocsTab, headingQuery?: string) => {
    setDocsTab(tab);
    setAppMode('docs');
    if (headingQuery) {
      setDocsScrollQuery(headingQuery);
    }
  }, []);

  const clearDocsScrollQuery = useCallback(() => setDocsScrollQuery(null), []);

  const setShareModalAssetId = useCallback(
    (id: string | null) => {
      if (!id) {
        setShareModalAssetIdState(null);
        return;
      }
      const target = assets.find((a) => a.id === id);
      if (!target || !canShareAsset(currentUser, target, spaces, teams)) {
        showToast(
          'Sharing restricted',
          'You do not have permission to manage sharing settings for this file.',
          'info'
        );
        return;
      }
      setShareModalAssetIdState(id);
    },
    [assets, currentUser, spaces, teams, showToast]
  );

  const openCreateProjectDialog = useCallback(() => {
    if (currentUser.orgRole === 'guest') {
      showToast(
        'Project creation restricted',
        'External guests cannot create organization projects.',
        'info'
      );
      return;
    }
    setProjectDialogState({ open: true, mode: 'create' });
  }, [currentUser.orgRole, showToast]);

  const openEditProjectDialog = useCallback(
    (projectId: string) => {
      const proj = projects.find((p) => p.id === projectId);
      if (!proj || !canManageProject(currentUser, proj, teams)) {
        showToast(
          'Access restricted',
          'Only project leads, team leads, or admins can edit project settings.',
          'info'
        );
        return;
      }
      setProjectDialogState({ open: true, mode: 'edit', projectId });
    },
    [projects, currentUser, teams, showToast]
  );

  const closeProjectDialog = useCallback(() => {
    setProjectDialogState((prev) => ({ ...prev, open: false }));
  }, []);

  const setActiveProjectScope = useCallback(
    (nextScope: string | null) => {
      let resolvedScope: string | null = nextScope;
      if (resolvedScope) {
        const targetProj = projects.find((p) => p.id === resolvedScope);
        if (
          !targetProj ||
          targetProj.status === 'archived' ||
          !canViewProject(currentUser, targetProj, teams)
        ) {
          resolvedScope = null;
        }
      }

      setActiveProjectScopeState(resolvedScope);

      const matchingSessions = copilotSessions.filter(
        (s) =>
          canViewCopilotSession(currentUser, s) &&
          (s.projectId ?? null) === resolvedScope
      );
      const emptySession = matchingSessions.find((s) => s.messages.length === 0);
      if (emptySession) {
        setActiveCopilotSessionId(emptySession.id);
      } else if (matchingSessions.length > 0) {
        setActiveCopilotSessionId(matchingSessions[0].id);
      } else {
        const id = createUniqueId('cs');
        const fresh: CopilotSession = {
          id,
          ownerId: currentUser.id,
          title: 'New chat',
          updatedAt: 'Just now',
          messages: [],
          projectId: resolvedScope ?? undefined,
        };
        setCopilotSessions((prev) => {
          const existingEmpty = prev.find(
            (s) =>
              canViewCopilotSession(currentUser, s) &&
              (s.projectId ?? null) === resolvedScope &&
              s.messages.length === 0
          );
          if (existingEmpty) return prev;
          return [fresh, ...prev];
        });
        setActiveCopilotSessionId(id);
      }
      setHomeInConversation(false);
    },
    [projects, currentUser, teams, copilotSessions]
  );

  const currentSnapshot = useMemo<NavSnapshot>(
    () => ({
      appMode,
      docsTab,
      activeModule,
      activeChannelId,
      homeInConversation,
      activeAssetId,
      selectedSpaceId,
      driveSection,
      taskScope,
      activeProjectId,
      activeProjectScope,
      adminTab,
      contactsTab,
      activeAgentId,
      activeAgentsView,
      activeAgentDetailTab,
    }),
    [
      appMode,
      docsTab,
      activeModule,
      activeChannelId,
      homeInConversation,
      activeAssetId,
      selectedSpaceId,
      driveSection,
      taskScope,
      activeProjectId,
      activeProjectScope,
      adminTab,
      contactsTab,
      activeAgentId,
      activeAgentsView,
      activeAgentDetailTab,
    ]
  );

  const isTraversingHistoryRef = useRef(false);
  const [historyState, setHistoryState] = useState<{ stack: NavSnapshot[]; index: number }>(() => ({
    stack: [currentSnapshot],
    index: 0,
  }));
  const historyRef = useRef(historyState);
  historyRef.current = historyState;

  useEffect(() => {
    if (isTraversingHistoryRef.current) {
      isTraversingHistoryRef.current = false;
      setHistoryState((prev) => {
        const active = prev.stack[prev.index];
        if (active && snapshotsEqual(active, currentSnapshot)) {
          return prev;
        }
        const nextStack = [...prev.stack];
        nextStack[prev.index] = currentSnapshot;
        const next = { stack: nextStack, index: prev.index };
        historyRef.current = next;
        return next;
      });
      return;
    }

    setHistoryState((prev) => {
      const currentEntry = prev.stack[prev.index];
      if (currentEntry && snapshotsEqual(currentEntry, currentSnapshot)) {
        return prev;
      }
      const truncated = prev.stack.slice(0, prev.index + 1);
      const appended = [...truncated, currentSnapshot];
      const capped =
        appended.length > MAX_NAV_HISTORY
          ? appended.slice(appended.length - MAX_NAV_HISTORY)
          : appended;
      const next = {
        stack: capped,
        index: capped.length - 1,
      };
      historyRef.current = next;
      return next;
    });
  }, [currentSnapshot, historyState.index]);

  const restoreSnapshot = useCallback(
    (target: NavSnapshot, nextIndex: number) => {
      const safeModule: ModuleId =
        target.activeModule === 'admin' && !canAccessAdminConsole(currentUser)
          ? 'home'
          : target.activeModule;

      const targetSpace = target.selectedSpaceId
        ? spaces.find((s) => s.id === target.selectedSpaceId)
        : undefined;
      const safeSpaceId =
        targetSpace && canViewSpace(currentUser, targetSpace, teams)
          ? targetSpace.id
          : null;

      const safeDriveSection: DriveSection =
        target.driveSection === 'wiki' && !safeSpaceId ? 'all' : target.driveSection;

      const targetAsset = target.activeAssetId
        ? assets.find((a) => a.id === target.activeAssetId)
        : undefined;
      const safeAssetId =
        targetAsset && canViewAsset(currentUser, targetAsset, spaces, teams)
          ? targetAsset.id
          : null;

      const targetScopeProj = target.activeProjectScope
        ? projects.find((p) => p.id === target.activeProjectScope)
        : undefined;
      const safeProjectScope =
        targetScopeProj &&
        targetScopeProj.status !== 'archived' &&
        canViewProject(currentUser, targetScopeProj, teams)
          ? targetScopeProj.id
          : null;

      const targetActiveProj = projects.find((p) => p.id === target.activeProjectId);
      const fallbackActiveProj =
        projects.find((p) => p.status !== 'archived' && canViewProject(currentUser, p, teams)) ??
        projects[0];
      const safeActiveProjectId =
        targetActiveProj &&
        targetActiveProj.status !== 'archived' &&
        canViewProject(currentUser, targetActiveProj, teams)
          ? targetActiveProj.id
          : (fallbackActiveProj?.id ?? target.activeProjectId);

      const targetAgent = target.activeAgentId
        ? agents.find((a) => a.id === target.activeAgentId)
        : undefined;
      const safeAgentId =
        targetAgent && canViewAgent(currentUser, targetAgent, teams, projects)
          ? targetAgent.id
          : null;
      const safeAgentsView: AgentsView =
        currentUser.orgRole === 'guest' && target.activeAgentsView === 'audit'
          ? 'directory'
          : target.activeAgentsView;
      const safeAgentDetailTab: AgentDetailTab =
        currentUser.orgRole === 'guest' && target.activeAgentDetailTab === 'audit'
          ? 'playground'
          : target.activeAgentDetailTab;

      const targetChannel = channels.find((c) => c.id === target.activeChannelId);
      const targetChannelAgent = targetChannel?.agentDmId
        ? agents.find((a) => a.id === targetChannel.agentDmId)
        : undefined;
      const canAccessTargetChannel = Boolean(
        targetChannel &&
          canViewChannel(currentUser, targetChannel) &&
          (!targetChannel.agentDmId ||
            (targetChannelAgent &&
              canViewAgent(currentUser, targetChannelAgent, teams, projects)))
      );
      const safeChannelId = canAccessTargetChannel
        ? targetChannel!.id
        : channels.find((c) => {
            if (!canViewChannel(currentUser, c)) return false;
            if (!c.agentDmId) return true;
            const ag = agents.find((a) => a.id === c.agentDmId);
            return Boolean(ag && canViewAgent(currentUser, ag, teams, projects));
          })?.id;

      isTraversingHistoryRef.current = true;
      const nextHistory = { stack: historyRef.current.stack, index: nextIndex };
      historyRef.current = nextHistory;
      setHistoryState(nextHistory);

      setAppMode(target.appMode);
      setDocsTab(target.docsTab);
      setActiveModuleState(safeModule);
      setActiveChannelIdState(safeChannelId ?? '');
      setHomeInConversation(target.homeInConversation);
      setActiveAssetId(safeAssetId);
      setSelectedSpaceId(safeSpaceId);
      setDriveSection(safeDriveSection);
      setTaskScope(target.taskScope);
      setActiveProjectId(safeActiveProjectId);
      setActiveProjectScopeState(safeProjectScope);
      const matchingScopeSession =
        copilotSessions.find(
          (s) =>
            canViewCopilotSession(currentUser, s) &&
            (s.projectId ?? null) === safeProjectScope
        ) ??
        copilotSessions.find((s) => canViewCopilotSession(currentUser, s));
      setActiveCopilotSessionId(matchingScopeSession?.id ?? '');
      setAdminTab(target.adminTab);
      const safeContactsTab: ContactsTab =
        currentUser.orgRole === 'guest' &&
        (target.contactsTab === 'teams' || target.contactsTab === 'groups')
          ? 'org'
          : target.contactsTab;
      setContactsTab(safeContactsTab);
      setActiveAgentId(safeAgentId);
      setActiveAgentsView(safeAgentsView);
      setActiveAgentDetailTab(safeAgentDetailTab);
    },
    [currentUser, spaces, teams, assets, projects, copilotSessions, agents, channels]
  );

  const canGoBack = historyState.index > 0;
  const canGoForward = historyState.index < historyState.stack.length - 1;

  const goBack = useCallback(() => {
    const { stack, index } = historyRef.current;
    if (index <= 0) return;
    const prevSnapshot = stack[index - 1];
    if (!prevSnapshot) return;
    restoreSnapshot(prevSnapshot, index - 1);
  }, [restoreSnapshot]);

  const goForward = useCallback(() => {
    const { stack, index } = historyRef.current;
    if (index >= stack.length - 1) return;
    const nextSnapshot = stack[index + 1];
    if (!nextSnapshot) return;
    restoreSnapshot(nextSnapshot, index + 1);
  }, [restoreSnapshot]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        if (appMode === 'prototype' && activeModule === 'home') {
          setCopilotOpen(false);
          setCopilotFocusTick((n) => n + 1);
        } else {
          setCopilotOpen((prev) => !prev);
        }
      } else if (
        e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
      ) {
        const activeEl = document.activeElement as HTMLElement | null;
        const tag = activeEl?.tagName?.toLowerCase();
        const isEditable =
          tag === 'input' ||
          tag === 'textarea' ||
          Boolean(activeEl?.isContentEditable) ||
          activeEl?.getAttribute('contenteditable') === 'true';
        if (isEditable) return;
        e.preventDefault();
        if (e.key === 'ArrowLeft') {
          goBack();
        } else {
          goForward();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [appMode, activeModule, goBack, goForward]);

  const switchCurrentUser = useCallback(
    (userId: string) => {
      const nextUser = users.find((u) => u.id === userId);
      if (!nextUser) return;

      setCurrentUserId(nextUser.id);

      if (selectedSpaceId) {
        const activeSpaceObj = spaces.find((s) => s.id === selectedSpaceId);
        if (!activeSpaceObj || !canViewSpace(nextUser, activeSpaceObj, teams)) {
          setSelectedSpaceId(null);
          setDriveSection((prev) => (prev === 'wiki' ? 'all' : prev));
        }
      }

      if (activeAssetId) {
        const activeAssetObj = assets.find((a) => a.id === activeAssetId);
        if (!activeAssetObj || !canViewAsset(nextUser, activeAssetObj, spaces, teams)) {
          setActiveAssetId(null);
        }
      }

      let nextScope = activeProjectScope;
      if (activeProjectScope) {
        const scopedProj = projects.find((p) => p.id === activeProjectScope);
        if (
          !scopedProj ||
          scopedProj.status === 'archived' ||
          !canViewProject(nextUser, scopedProj, teams)
        ) {
          nextScope = null;
          setActiveProjectScopeState(null);
        }
      }

      const nextUserSessions = copilotSessions.filter(
        (s) =>
          canViewCopilotSession(nextUser, s) &&
          (s.projectId ?? null) === nextScope
      );
      if (nextUserSessions.length > 0) {
        setActiveCopilotSessionId(nextUserSessions[0].id);
      } else {
        const fallbackSession = copilotSessions.find((s) =>
          canViewCopilotSession(nextUser, s)
        );
        if (fallbackSession) {
          setActiveCopilotSessionId(fallbackSession.id);
        } else {
          const freshId = createUniqueId(`cs-${nextUser.id}`);
          setCopilotSessions((prev) => [
            {
              id: freshId,
              ownerId: nextUser.id,
              title: 'New chat',
              updatedAt: 'Just now',
              messages: [],
              projectId: nextScope ?? undefined,
            },
            ...prev,
          ]);
          setActiveCopilotSessionId(freshId);
        }
      }
      setHomeInConversation(false);

      // Sync active Chat channel (including agent DM visibility check)
      const activeChObj = channels.find((c) => c.id === activeChannelId);
      const activeChAgent = activeChObj?.agentDmId
        ? agents.find((a) => a.id === activeChObj.agentDmId)
        : null;
      const canAccessActiveCh =
        activeChObj &&
        canViewChannel(nextUser, activeChObj) &&
        (!activeChObj.agentDmId ||
          (activeChAgent && canViewAgent(nextUser, activeChAgent, teams, projects)));
      if (!canAccessActiveCh) {
        const nextCh = channels.find((c) => {
          if (!canViewChannel(nextUser, c)) return false;
          if (!c.agentDmId) return true;
          const ag = agents.find((a) => a.id === c.agentDmId);
          return Boolean(ag && canViewAgent(nextUser, ag, teams, projects));
        });
        setActiveChannelIdState(nextCh?.id ?? '');
      }

      // Sync active & home-selected Agents
      if (activeAgentId) {
        const curAgent = agents.find((a) => a.id === activeAgentId);
        if (!curAgent || !canViewAgent(nextUser, curAgent, teams, projects)) {
          setActiveAgentId(null);
        }
      }
      if (homeSelectedAgentId) {
        const homeAgent = agents.find((a) => a.id === homeSelectedAgentId);
        if (
          !homeAgent ||
          homeAgent.status !== 'published' ||
          !canViewAgent(nextUser, homeAgent, teams, projects)
        ) {
          setHomeSelectedAgentId(null);
        }
      }
      if (nextUser.orgRole === 'guest') {
        if (activeAgentsView === 'audit') {
          setActiveAgentsView('directory');
        }
        if (activeAgentDetailTab === 'audit') {
          setActiveAgentDetailTab('playground');
        }
      }

      // Sync active Mail message
      const userEmails = emails.filter((e) => canViewEmail(nextUser, e));
      const activeMailObj = userEmails.find((e) => e.id === activeEmailId);
      if (!activeMailObj) {
        const folderMatch = userEmails.find((e) =>
          mailFolder === 'starred' ? e.starred : e.folder === mailFolder
        );
        setActiveEmailIdState(folderMatch?.id ?? userEmails[0]?.id ?? null);
      }

      // Sync active Meeting
      const activeMtgObj = meetings.find((m) => m.id === activeMeetingId);
      if (!activeMtgObj || !canViewMeeting(nextUser, activeMtgObj)) {
        const nextMtg = meetings.find((m) => canViewMeeting(nextUser, m));
        if (nextMtg) setActiveMeetingId(nextMtg.id);
      }

      // Sync active Approval
      const userApprovals = approvals.filter((a) => canViewApproval(nextUser, a));
      const activeAprObj = userApprovals.find((a) => a.id === selectedApprovalId);
      if (!activeAprObj) {
        const pendingMine = userApprovals.find((a) =>
          isApprovalPendingForUser(nextUser, a)
        );
        setSelectedApprovalId(pendingMine?.id ?? userApprovals[0]?.id ?? '');
      }

      const currentTaskProj = projects.find((p) => p.id === activeProjectId);
      if (
        !currentTaskProj ||
        currentTaskProj.status === 'archived' ||
        !canViewProject(nextUser, currentTaskProj, teams)
      ) {
        const fallbackProj = projects.find(
          (p) => p.status !== 'archived' && canViewProject(nextUser, p, teams)
        );
        if (fallbackProj) {
          setActiveProjectId(fallbackProj.id);
        } else {
          setTaskScope('my');
        }
      }

      if (activeModule === 'admin' && !canAccessAdminConsole(nextUser)) {
        setActiveModuleState('home');
      }

      if (
        nextUser.orgRole === 'guest' &&
        (contactsTab === 'teams' || contactsTab === 'groups')
      ) {
        setContactsTab('org');
      }

      if (nextUser.orgRole === 'guest' && calendarViewMode === 'rooms') {
        setCalendarViewMode('week');
      }

      setSelectedTaskId(null);
      setShareModalAssetIdState(null);
      setCreateMeetingModalOpen(false);
      setCreateEventModalOpen(false);
      setCreateEventPrefill(null);
      setCreateApprovalModalOpen(false);
      setCreateIssueModalOpen(false);

      const badge = getPersonaRoleBadge(nextUser, teams);
      appendAudit(
        'AUTH',
        'PERSONA_SWITCHED',
        `${nextUser.name} (${badge.label})`,
        `Switched active workspace persona to ${nextUser.name} (${nextUser.role} · orgRole=${nextUser.orgRole}).`,
        'ALLOWED',
        nextUser.id
      );
      showToast(
        `Switched view to ${nextUser.name} (${badge.label})`,
        `Permissions, Chat, Mail, Calendar, Tasks, Agents, and Copilot updated for ${nextUser.departmentName}.`,
        'info'
      );
    },
    [
      users,
      selectedSpaceId,
      spaces,
      teams,
      activeAssetId,
      assets,
      activeProjectScope,
      activeProjectId,
      projects,
      copilotSessions,
      channels,
      activeChannelId,
      agents,
      activeAgentId,
      homeSelectedAgentId,
      activeAgentsView,
      activeAgentDetailTab,
      emails,
      activeEmailId,
      mailFolder,
      meetings,
      activeMeetingId,
      approvals,
      selectedApprovalId,
      activeModule,
      contactsTab,
      calendarViewMode,
      setCreateEventModalOpen,
      appendAudit,
      showToast,
    ]
  );

  const setSpaceCreationPolicy = useCallback(
    (policy: SpaceCreationPolicy) => {
      setSpaceCreationPolicyState(policy);
      const label =
        policy === 'admins_only'
          ? 'Admins Only'
          : policy === 'admins_and_leads'
            ? 'Admins & Team Leads'
            : 'All Members';
      appendAudit(
        'PERMISSION',
        'SPACE_CREATION_POLICY_UPDATED',
        label,
        `Updated workspace Space creation policy to "${label}".`,
        'ALLOWED'
      );
      showToast('Space creation policy updated', `Who can create Spaces: ${label}.`, 'success');
    },
    [appendAudit, showToast]
  );

  const setCurrentUserStatus = useCallback(
    (status: PresenceStatus) => {
      setUsers((prev) => prev.map((u) => (u.id === currentUserId ? { ...u, status } : u)));
      showToast('Presence updated', 'Status synced across Chat, Contacts, and Calendar.', 'info');
    },
    [currentUserId, showToast]
  );

  const setActiveChannelId = useCallback(
    (id: string) => {
      setActiveChannelIdState(id);
      setChannels((prev) =>
        prev.map((c) =>
          c.id === id
            ? {
                ...c,
                unreadByUser: {
                  ...c.unreadByUser,
                  [currentUserId]: 0,
                },
              }
            : c
        )
      );
    },
    [currentUserId]
  );

  const openCreateGroupModal = useCallback(
    (preselectedUserIds: string[] = []) => {
      if (currentUser.orgRole === 'guest') {
        showToast(
          'Group creation restricted',
          'External guests can start 1:1 DMs with project collaborators.',
          'info'
        );
        return;
      }
      setCreateGroupPreselectedUserIds(preselectedUserIds);
      setAppMode('prototype');
      setActiveModuleState('chat');
      setCreateGroupOpen(true);
    },
    [currentUser.orgRole, showToast]
  );

  const openStartDmModal = useCallback(() => {
    setAppMode('prototype');
    setActiveModuleState('chat');
    setStartDmOpen(true);
  }, []);

  const createGroupChat = useCallback(
    (input: {
      name: string;
      description?: string;
      memberIds: string[];
      isPrivate?: boolean;
      deptSynced?: boolean;
    }) => {
      if (currentUser.orgRole === 'guest') {
        showToast(
          'Group creation restricted',
          'External guests cannot create internal group channels.',
          'info'
        );
        return;
      }
      const cleanedName = input.name.trim().replace(/^#/, '').slice(0, 48);
      const finalName = cleanedName || `Team Group ${channels.length + 1}`;
      const uniqueMembers = Array.from(new Set([currentUserId, ...input.memberIds]));
      const newChannelId = createUniqueId('ch');

      const initialUnread: Record<string, number> = {};
      for (const uid of uniqueMembers) {
        if (uid !== currentUserId) initialUnread[uid] = 1;
      }

      const newChannel: ChatChannel = {
        id: newChannelId,
        name: finalName,
        kind: 'channel',
        private: Boolean(input.isPrivate),
        deptSynced: Boolean(input.deptSynced),
        unreadByUser: initialUnread,
        description: input.description?.trim() || `Group conversation with ${uniqueMembers.length} members.`,
        memberIds: uniqueMembers,
      };

      const memberNames = uniqueMembers
        .filter((id) => id !== currentUserId)
        .map((id) => getUserById(id).name.split(' ')[0]);
      const invitedSummary =
        memberNames.length > 0 ? ` with ${memberNames.join(', ')}` : '';

      const systemMsg: ChatMessage = {
        id: createUniqueId('msg-sys'),
        channelId: newChannelId,
        senderId: currentUserId,
        timestamp: nowTimeStr(),
        isSystem: true,
        content: `${currentUser.name} created #${finalName}${invitedSummary}.`,
      };

      setChannels((prev) => [newChannel, ...prev]);
      setMessages((prev) => [...prev, systemMsg]);
      setActiveChannelIdState(newChannelId);
      setActiveModuleState('chat');
      setAppMode('prototype');
      setCreateGroupOpen(false);
      toast.success(`Group #${finalName} created`, {
        description: `${uniqueMembers.length} members added to the conversation.`,
      });
    },
    [channels.length, currentUserId, currentUser.name, currentUser.orgRole, getUserById, showToast]
  );

  const addMembersToChannel = useCallback(
    (channelId: string, memberIds: string[]) => {
      if (currentUser.orgRole === 'guest') {
        showToast(
          'Access restricted',
          'External guests cannot invite members to channels.',
          'info'
        );
        return;
      }
      const ch = channels.find((c) => c.id === channelId);
      if (!ch || !canViewChannel(currentUser, ch)) return;
      const toAdd = memberIds.filter((id) => !ch.memberIds.includes(id));
      if (toAdd.length === 0) return;

      const nextMemberIds = [...ch.memberIds, ...toAdd];
      const nextChannel: ChatChannel = { ...ch, memberIds: nextMemberIds };
      const existingAgentIds = ch.agentIds ?? [];
      const survivingAgentIds: string[] = [];
      const removedAgents: { agent: AgentDefinition; reason: string }[] = [];

      for (const agentId of existingAgentIds) {
        const ag = agents.find((a) => a.id === agentId);
        if (!ag) continue;
        const compat = checkAgentChannelCompatibility(
          ag,
          nextChannel,
          users,
          teams,
          spaces,
          projects,
          currentUserId
        );
        if (compat.allowed) {
          survivingAgentIds.push(agentId);
        } else {
          removedAgents.push({
            agent: ag,
            reason:
              compat.reason ??
              `Removed from #${ch.name} after channel membership changed.`,
          });
        }
      }

      const addedNames = toAdd.map((id) => getUserById(id).name).join(', ');
      const addedHasGuest = toAdd.some((id) => getUserById(id).orgRole === 'guest');
      setChannels((prev) =>
        prev.map((c) =>
          c.id === channelId
            ? {
                ...c,
                memberIds: nextMemberIds,
                ...(c.agentIds ? { agentIds: survivingAgentIds } : {}),
              }
            : c
        )
      );

      const ts = nowTimeStr();
      const sysMsg: ChatMessage = {
        id: createUniqueId('msg-sys'),
        channelId,
        senderId: currentUserId,
        timestamp: ts,
        isSystem: true,
        content: `${currentUser.name} added ${addedNames} to #${ch.name}.`,
      };
      const newMessages: ChatMessage[] = [sysMsg];

      if (removedAgents.length > 0) {
        const removedHandles = removedAgents.map((r) => `@${r.agent.handle}`).join(', ');
        newMessages.push({
          id: createUniqueId('msg-sys-ag'),
          channelId,
          senderId: currentUserId,
          timestamp: ts,
          isSystem: true,
          content: `Zero-Leak Guardrail automatically removed ${removedHandles} from #${ch.name} (${removedAgents[0].reason}).`,
        });

        const auditTime = new Date().toLocaleTimeString('en-GB', { hour12: false });
        const newAgentLogs: AgentAuditEntry[] = removedAgents.map((r) => ({
          id: createUniqueId('aaud-rm'),
          agentId: r.agent.id,
          agentName: r.agent.name,
          agentVisibility: r.agent.visibility,
          agentOwnerId: r.agent.ownerId,
          agentOwnerTeamId: r.agent.ownerTeamId,
          invokedByUserId: currentUserId,
          surface: 'chat-group',
          channelId: ch.id,
          prompt: `Channel membership change in #${ch.name} (added ${addedNames})`,
          outcome: 'blocked',
          reason: r.reason,
          retrievedAssetIds: [],
          blockedAssetIds: r.agent.knowledgeAssetIds,
          timestamp: auditTime,
        }));
        setAgentAuditLogs((prev) => [...newAgentLogs, ...prev]);

        appendAudit(
          'AI_RAG',
          'CHANNEL_AGENTS_REMOVED',
          `#${ch.name}`,
          `Removed ${removedHandles} after adding ${addedNames}: ${removedAgents[0].reason}`,
          'BLOCKED'
        );
      }

      setMessages((prev) => [...prev, ...newMessages]);
      setAddMembersOpen(false);
      toast.success('Members added', {
        description: `Added ${addedNames} to #${ch.name}.`,
      });
      if (removedAgents.length > 0) {
        const removedHandles = removedAgents.map((r) => `@${r.agent.handle}`).join(', ');
        showToast(
          addedHasGuest
            ? 'Removed incompatible internal agent(s) after adding External Guest'
            : 'Removed incompatible agent(s) after member update',
          `${removedHandles} removed from #${ch.name} to enforce Zero-Leak RBAC.`,
          'info'
        );
      }
    },
    [
      channels,
      currentUser,
      currentUserId,
      agents,
      users,
      teams,
      spaces,
      projects,
      getUserById,
      appendAudit,
      showToast,
    ]
  );

  const sendMessage = useCallback(
    (channelId: string, content: string, urgent = false, linkPreview?: ChatLinkPreview) => {
      const targetChannel = channels.find((c) => c.id === channelId);
      if (!targetChannel || !canViewChannel(currentUser, targetChannel)) {
        showToast('Access restricted', 'You do not have permission to post in this channel.', 'info');
        return;
      }

      let safeLinkPreview = linkPreview;
      if (linkPreview) {
        const linkedAsset = assets.find((a) => a.id === linkPreview.assetId);
        if (!linkedAsset || !canViewAsset(currentUser, linkedAsset, spaces, teams)) {
          appendAudit(
            'PERMISSION',
            'CHAT_LINK_PREVIEW_DENIED',
            linkPreview.title || linkPreview.assetId,
            `${currentUser.name} attempted to share a restricted workspace link preview in #${targetChannel.name}.`,
            'BLOCKED'
          );
          showToast(
            'Access restricted',
            'You do not have permission to share that workspace file.',
            'info'
          );
          safeLinkPreview = undefined;
        }
      }

      const trimmed = content.trim();
      if (!trimmed && !safeLinkPreview) return;
      const msg: ChatMessage = {
        id: createUniqueId('msg'),
        channelId,
        senderId: currentUserId,
        timestamp: nowTimeStr(),
        content: trimmed || `Shared Workspace asset: ${safeLinkPreview?.title}`,
        urgent,
        linkPreview: safeLinkPreview,
      };
      setMessages((prev) => [...prev, msg]);
      setChannels((prev) =>
        prev.map((c) => {
          if (c.id !== channelId) return c;
          const nextUnread = { ...c.unreadByUser };
          for (const memberId of c.memberIds) {
            if (memberId !== currentUserId) {
              nextUnread[memberId] = (nextUnread[memberId] ?? 0) + 1;
            }
          }
          nextUnread[currentUserId] = 0;
          return { ...c, unreadByUser: nextUnread };
        })
      );
    },
    [channels, currentUser, currentUserId, assets, spaces, teams, appendAudit, showToast]
  );

  const toggleReaction = useCallback((messageId: string, emoji: string) => {
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== messageId) return m;
        const list = m.reactions ?? [];
        const existing = list.find((r) => r.emoji === emoji);
        if (existing) {
          const next = existing.reacted
            ? list
                .map((r) => (r.emoji === emoji ? { ...r, count: r.count - 1, reacted: false } : r))
                .filter((r) => r.count > 0)
            : list.map((r) => (r.emoji === emoji ? { ...r, count: r.count + 1, reacted: true } : r));
          return { ...m, reactions: next };
        }
        return { ...m, reactions: [...list, { emoji, count: 1, reacted: true }] };
      })
    );
  }, []);

  const generateNextTaskKey = useCallback((prefix: string, list: TaskItem[]) => {
    const maxNum = list.reduce((max, t) => {
      if (t.key && t.key.startsWith(prefix)) {
        const parsed = Number.parseInt(t.key.slice(prefix.length), 10);
        if (!Number.isNaN(parsed) && parsed > max) return parsed;
      }
      return max;
    }, 100);
    return `${prefix}${maxNum + 1}`;
  }, []);

  const addTask = useCallback(
    (input: {
      title: string;
      issueType?: TaskIssueType;
      dueDate?: string;
      startDate?: string;
      priority?: TaskPriority;
      status?: TaskStatus;
      storyPoints?: number;
      labels?: string[];
      sprintId?: string;
      epicId?: string;
      blockedByKey?: string;
      reporterId?: string;
      projectId?: string;
      assigneeId?: string;
      notes?: string;
      sourceType?: TaskSourceType;
      sourceLabel?: string;
      sourceModule?: ModuleId;
      sourceEntityId?: string;
    }) => {
      const resolvedProjectId =
        'projectId' in input ? input.projectId : (activeProjectScope ?? undefined);
      const id = createUniqueId('tsk');
      const status: TaskStatus = input.status ?? 'todo';
      const completed = status === 'done' || status === 'declined';
      const startDate =
        input.startDate !== undefined ? normalizeTaskDate(input.startDate) : WORKSPACE_TODAY_ISO;
      const dueDate =
        input.dueDate !== undefined ? normalizeTaskDate(input.dueDate) : WORKSPACE_TODAY_ISO;
      const targetProj = resolvedProjectId
        ? projects.find((p) => p.id === resolvedProjectId)
        : undefined;
      const generatedKey = targetProj
        ? generateNextTaskKey(`${targetProj.key}-`, tasks)
        : undefined;

      const item: TaskItem = {
        id,
        key: generatedKey,
        issueType: input.issueType ?? 'task',
        title: input.title,
        completed,
        status,
        startDate,
        dueDate,
        bucket: getTaskDateBucket(dueDate, completed, status),
        priority: input.priority ?? 'medium',
        storyPoints: input.storyPoints,
        labels: input.labels,
        sprintId: input.sprintId,
        epicId: input.epicId,
        blockedByKey: input.blockedByKey,
        reporterId: input.reporterId ?? currentUserId,
        sourceType: input.sourceType ?? 'personal',
        sourceLabel: input.sourceLabel ?? (targetProj ? targetProj.name : 'Personal To-Do'),
        sourceModule: input.sourceModule ?? 'tasks',
        sourceEntityId: input.sourceEntityId,
        assigneeId: input.assigneeId ?? currentUserId,
        projectId: resolvedProjectId,
        notes: input.notes,
      };
      setTasks((prev) => [item, ...prev]);
      return id;
    },
    [projects, tasks, generateNextTaskKey, currentUserId, activeProjectScope]
  );

  const canMutateTask = useCallback(
    (task: TaskItem): boolean => {
      if (task.projectId) {
        const proj = projects.find((p) => p.id === task.projectId);
        if (!proj || proj.status === 'archived' || !canViewProject(currentUser, proj, teams)) {
          return false;
        }
        if (currentUser.orgRole === 'guest') {
          return task.assigneeId === currentUser.id;
        }
        return true;
      }
      if (task.status === 'triage') {
        return currentUser.orgRole !== 'guest';
      }
      return (
        task.assigneeId === currentUser.id ||
        task.reporterId === currentUser.id ||
        isOrgAdmin(currentUser)
      );
    },
    [projects, currentUser, teams]
  );

  const updateTask = useCallback(
    (taskId: string, patch: Partial<Omit<TaskItem, 'id'>>) => {
      const target = tasks.find((t) => t.id === taskId);
      if (!target) return;
      if (!canMutateTask(target)) {
        appendAudit(
          'PERMISSION',
          'TASK_UPDATE_DENIED',
          target.key ?? target.title,
          `${currentUser.name} attempted to update "${target.title}" without task permission.`,
          'BLOCKED'
        );
        showToast('Access restricted', 'You do not have permission to edit this task.', 'info');
        return;
      }
      if (patch.projectId && patch.projectId !== target.projectId) {
        const nextProj = projects.find((p) => p.id === patch.projectId);
        if (
          !nextProj ||
          nextProj.status === 'archived' ||
          !canViewProject(currentUser, nextProj, teams) ||
          currentUser.orgRole === 'guest'
        ) {
          showToast('Access restricted', 'You cannot move this task to that project.', 'info');
          return;
        }
      }
      setTasks((prev) =>
        prev.map((t) => {
          if (t.id !== taskId) return t;
          const next: TaskItem = { ...t, ...patch };
          if (patch.startDate !== undefined) {
            next.startDate = normalizeTaskDate(patch.startDate);
          }
          if (patch.dueDate !== undefined) {
            next.dueDate = normalizeTaskDate(patch.dueDate);
          }
          if (patch.status !== undefined && patch.completed === undefined) {
            next.completed = patch.status === 'done' || patch.status === 'declined';
          } else if (patch.completed !== undefined && patch.status === undefined) {
            next.status = patch.completed ? 'done' : t.status === 'done' ? 'todo' : t.status;
          }
          next.bucket = getTaskDateBucket(next.dueDate, next.completed, next.status);
          if (next.status === 'done' && t.status !== 'done' && next.reporterId) {
            const entry: TaskActivityEntry = {
              id: createUniqueId('act'),
              actorId: currentUserId,
              text: `Marked Done by ${currentUser.name}`,
              timestamp: 'Just now',
            };
            next.activityLog = [...(t.activityLog ?? []), entry];
          }
          return next;
        })
      );
    },
    [tasks, canMutateTask, projects, currentUser, teams, currentUserId, appendAudit, showToast]
  );

  const reportIssue = useCallback(
    (input: {
      title: string;
      projectId?: string;
      issueType?: TaskIssueType;
      priority?: TaskPriority;
      dueDate?: string;
      stepsToReproduce?: string;
      environment?: string;
      notes?: string;
      sourceType?: TaskSourceType;
      sourceLabel?: string;
      sourceModule?: ModuleId;
      sourceEntityId?: string;
      reporterId?: string;
      assigneeId?: string;
    }): TaskItem => {
      const id = createUniqueId('tsk');
      const reporterId = input.reporterId ?? currentUserId;
      const reporter = getUserById(reporterId);
      const targetProj = input.projectId
        ? projects.find((p) => p.id === input.projectId)
        : undefined;
      const key = targetProj
        ? generateNextTaskKey(`${targetProj.key}-`, tasks)
        : generateNextTaskKey('TRI-', tasks);
      const sourceLabel =
        input.sourceLabel ?? (targetProj ? targetProj.name : 'General Triage');
      const sourceText =
        input.sourceModule && input.sourceModule !== 'tasks'
          ? sourceLabel
          : targetProj
            ? `${targetProj.name} Intake`
            : 'General Triage';
      const dueDate = input.dueDate !== undefined ? normalizeTaskDate(input.dueDate) : '';

      const initialActivity: TaskActivityEntry = {
        id: createUniqueId('act'),
        actorId: reporterId,
        text: `Reported by ${reporter.name} via ${sourceText}`,
        timestamp: 'Just now',
      };

      const item: TaskItem = {
        id,
        key,
        issueType: input.issueType ?? 'bug',
        title: input.title.trim() || 'Untitled issue report',
        completed: false,
        status: 'triage',
        startDate: '',
        dueDate,
        bucket: getTaskDateBucket(dueDate, false, 'triage'),
        priority: input.priority ?? 'medium',
        reporterId,
        reportedAt: 'Just now',
        triageDecision: 'pending',
        stepsToReproduce: input.stepsToReproduce?.trim() || undefined,
        environment: input.environment?.trim() || undefined,
        notes: input.notes?.trim() || undefined,
        sourceType: input.sourceType ?? 'personal',
        sourceLabel,
        sourceModule: input.sourceModule ?? 'tasks',
        sourceEntityId: input.sourceEntityId,
        assigneeId: input.assigneeId ?? '',
        projectId: targetProj?.id,
        activityLog: [initialActivity],
      };

      setTasks((prev) => [item, ...prev]);

      const leadUser = targetProj ? getUserById(targetProj.leadId) : currentUser;
      const notif: InboxNotification = {
        id: createUniqueId('notif-tri'),
        recipientId: leadUser.id,
        kind: 'task',
        title: targetProj
          ? `New ${key} in ${targetProj.name} Triage`
          : `New ${key} in General Triage`,
        preview: `${item.title} · Waiting for ${leadUser.name}`,
        actorId: reporterId,
        timestamp: 'Just now',
        unread: true,
        targetModule: 'tasks',
        targetEntityId: item.id,
      };
      setNotifications((prev) => [notif, ...prev]);

      if (targetProj) {
        showToast(
          `Sent to ${targetProj.name} Triage · Waiting for ${leadUser.name}`,
          `${key} · ${item.title}`,
          'success'
        );
      } else {
        showToast('Sent to General Triage', `${key} · ${item.title}`, 'success');
      }

      return item;
    },
    [projects, tasks, generateNextTaskKey, getUserById, currentUser, currentUserId, showToast]
  );

  const acceptTriageIssue = useCallback(
    (
      taskId: string,
      opts: {
        destination: 'backlog' | 'sprint';
        projectId: string;
        assigneeId: string;
        priority?: TaskPriority;
        dueDate?: string;
      }
    ) => {
      const target = tasks.find((t) => t.id === taskId);
      const targetProj = projects.find((p) => p.id === opts.projectId);
      if (!target || !targetProj) return;

      const activeSprint = sprints.find(
        (s) => s.projectId === opts.projectId && s.status === 'active'
      );
      const assignee = getUserById(opts.assigneeId);
      const needsRekey =
        !target.key ||
        target.key.startsWith('TRI-') ||
        !target.key.startsWith(`${targetProj.key}-`);
      const nextKey = needsRekey
        ? generateNextTaskKey(`${targetProj.key}-`, tasks)
        : target.key;

      const nextStatus: TaskStatus = opts.destination === 'sprint' ? 'todo' : 'backlog';
      const nextDueDate =
        opts.dueDate !== undefined
          ? normalizeTaskDate(opts.dueDate)
          : opts.destination === 'sprint' && activeSprint
            ? normalizeTaskDate(activeSprint.endDate)
            : normalizeTaskDate(target.dueDate);
      const nextStartDate = target.startDate
        ? normalizeTaskDate(target.startDate)
        : opts.destination === 'sprint'
          ? WORKSPACE_TODAY_ISO
          : '';

      const destLabel =
        opts.destination === 'sprint' && activeSprint
          ? activeSprint.name
          : opts.destination === 'sprint'
            ? 'Active Sprint'
            : 'Backlog';

      const entry: TaskActivityEntry = {
        id: createUniqueId('act'),
        actorId: currentUserId,
        text: `Accepted by ${currentUser.name} → Assigned to ${assignee.name} · Added to ${destLabel}`,
        timestamp: 'Just now',
      };

      setTasks((prev) =>
        prev.map((t) => {
          if (t.id !== taskId) return t;
          return {
            ...t,
            key: nextKey,
            projectId: opts.projectId,
            assigneeId: opts.assigneeId,
            status: nextStatus,
            completed: false,
            sprintId: opts.destination === 'sprint' ? activeSprint?.id : undefined,
            startDate: nextStartDate,
            dueDate: nextDueDate,
            bucket: getTaskDateBucket(nextDueDate, false, nextStatus),
            triagedById: currentUserId,
            triagedAt: 'Just now',
            triageDecision: 'accepted',
            priority: opts.priority ?? t.priority,
            activityLog: [...(t.activityLog ?? []), entry],
          };
        })
      );

      if (target.reporterId) {
        const notif: InboxNotification = {
          id: createUniqueId('notif-acc'),
          recipientId: target.reporterId,
          kind: 'task',
          title: `${nextKey} accepted by ${currentUser.name}`,
          preview: `Assigned to ${assignee.name} · Added to ${destLabel}`,
          actorId: currentUserId,
          timestamp: 'Just now',
          unread: true,
          targetModule: 'tasks',
          targetEntityId: target.id,
        };
        setNotifications((prev) => [notif, ...prev]);
      }

      showToast(
        `Accepted ${nextKey} → ${targetProj.name}`,
        `Assigned to ${assignee.name} · Added to ${destLabel}.`,
        'success'
      );
    },
    [tasks, projects, sprints, getUserById, generateNextTaskKey, currentUser.name, currentUserId, showToast]
  );

  const declineTriageIssue = useCallback(
    (taskId: string, decision: 'declined' | 'duplicate', reason?: string) => {
      const target = tasks.find((t) => t.id === taskId);
      if (!target) return;
      const trimmedReason = reason?.trim();
      const label = decision === 'duplicate' ? 'Duplicate' : 'Declined';
      const entry: TaskActivityEntry = {
        id: createUniqueId('act'),
        actorId: currentUserId,
        text: `Marked as ${label} by ${currentUser.name}${
          trimmedReason ? ` · "${trimmedReason}"` : ''
        }`,
        timestamp: 'Just now',
      };

      setTasks((prev) =>
        prev.map((t) => {
          if (t.id !== taskId) return t;
          return {
            ...t,
            status: 'declined',
            completed: true,
            bucket: getTaskDateBucket(t.dueDate, true, 'declined'),
            triagedById: currentUserId,
            triagedAt: 'Just now',
            triageDecision: decision,
            activityLog: [...(t.activityLog ?? []), entry],
          };
        })
      );

      if (target.reporterId) {
        const notif: InboxNotification = {
          id: createUniqueId('notif-dec'),
          recipientId: target.reporterId,
          kind: 'task',
          title: `${target.key ?? 'Issue'} marked ${label}`,
          preview: trimmedReason || `Reviewed by ${currentUser.name} in Triage.`,
          actorId: currentUserId,
          timestamp: 'Just now',
          unread: true,
          targetModule: 'tasks',
          targetEntityId: target.id,
        };
        setNotifications((prev) => [notif, ...prev]);
      }

      showToast(
        `${target.key ?? 'Issue'} marked ${label}`,
        trimmedReason || 'Reporter notified and moved out of active Triage.',
        'info'
      );
    },
    [tasks, currentUser.name, currentUserId, showToast]
  );

  const createProject = useCallback(
    (input: CreateProjectInput): TaskProject | null => {
      if (currentUser.orgRole === 'guest') {
        appendAudit(
          'PERMISSION',
          'PROJECT_CREATE_DENIED',
          input.name.trim() || 'Untitled Project',
          `External guests cannot create workspace projects (${currentUser.name}).`,
          'BLOCKED'
        );
        showToast('Action restricted', 'External guests cannot create projects.', 'info');
        return null;
      }

      const id = createUniqueId('proj');
      const rawName = input.name.trim() || 'Untitled Project';
      const customKey = input.key?.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 5);
      const words = rawName
        .replace(/[^a-zA-Z0-9\s]/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      let baseKey = customKey && customKey.length >= 2
        ? customKey
        : words.length >= 3
          ? `${words[0][0]}${words[1][0]}${words[2][0]}`
          : words.length === 2
            ? `${words[0].slice(0, 2)}${words[1][0]}`
            : rawName.replace(/[^a-zA-Z0-9]/g, '').slice(0, 3);
      baseKey = (baseKey || 'PRJ').toUpperCase().padEnd(2, 'X').slice(0, 5);
      const existingKeys = new Set(projects.map((p) => p.key));
      let uniqueKey = baseKey;
      if (existingKeys.has(uniqueKey)) {
        uniqueKey = `${baseKey.slice(0, Math.min(3, baseKey.length))}${String((projects.length % 9) + 1)}`;
      }

      const created: TaskProject = {
        id,
        key: uniqueKey,
        name: rawName,
        color: input.color ?? '#2563eb',
        description: input.description?.trim() || 'Shared project tasks, files, and milestones.',
        leadId: currentUserId,
        memberIds:
          input.memberIds && input.memberIds.length > 0
            ? Array.from(new Set([currentUserId, ...input.memberIds]))
            : [currentUserId],
        ownerTeamId: input.ownerTeamId || undefined,
        visibility: input.visibility ?? 'company',
        defaultSpaceId: input.defaultSpaceId || undefined,
        status: 'active',
      };
      const initialSprint: TaskSprint = {
        id: createUniqueId('spr'),
        projectId: id,
        name: 'Sprint 1',
        goal: `Kickoff milestones for ${rawName}`,
        startDate: WORKSPACE_TODAY_ISO,
        endDate: addDaysIso(WORKSPACE_TODAY_ISO, 13),
        status: 'active',
      };
      setProjects((prev) => [...prev, created]);
      setSprints((prev) => [...prev, initialSprint]);
      setActiveProjectId(id);
      if (activeModule === 'tasks') {
        setTaskScope('project');
      }
      showToast('Project created', `"${created.name}" (${created.key}) is ready.`, 'success');
      return created;
    },
    [projects, currentUser.orgRole, currentUser.name, currentUserId, activeModule, appendAudit, showToast]
  );

  const updateProject = useCallback(
    (projectId: string, patch: UpdateProjectInput) => {
      const existing = projects.find((p) => p.id === projectId);
      if (!existing) return;
      if (!canManageProject(currentUser, existing, teams)) {
        appendAudit(
          'PERMISSION',
          'PROJECT_UPDATE_DENIED',
          existing.name,
          `User ${currentUser.name} attempted to update "${existing.name}" without management permission.`,
          'BLOCKED'
        );
        showToast(
          'Access denied',
          'Only project leads, team leads, or Org Admins can edit project settings.',
          'info'
        );
        return;
      }

      setProjects((prev) =>
        prev.map((p) => {
          if (p.id !== projectId) return p;
          const cleanedKey = patch.key
            ? patch.key.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 5) || p.key
            : p.key;
          return {
            ...p,
            ...patch,
            key: cleanedKey,
          };
        })
      );

      if (patch.status === 'archived' && activeProjectScope === projectId) {
        setActiveProjectScope(null);
      }

      if (patch.status === 'archived' && activeProjectId === projectId) {
        const fallback = projects.find(
          (p) =>
            p.id !== projectId &&
            p.status !== 'archived' &&
            canViewProject(currentUser, p, teams)
        );
        if (fallback) {
          setActiveProjectId(fallback.id);
        } else {
          setTaskScope('my');
        }
      }
    },
    [activeProjectScope, setActiveProjectScope, activeProjectId, projects, currentUser, teams, appendAudit, showToast]
  );

  const startSprint = useCallback(
    (sprintId: string) => {
      const target = sprints.find((s) => s.id === sprintId);
      if (!target) return;
      setSprints((prev) =>
        prev.map((s) => {
          if (s.id === sprintId) return { ...s, status: 'active' };
          if (s.projectId === target.projectId && s.status === 'active') {
            return { ...s, status: 'completed' };
          }
          return s;
        })
      );
      showToast(`${target.name} started`, target.goal || 'Sprint is now active on the Board.', 'success');
    },
    [sprints, showToast]
  );

  const completeSprint = useCallback(
    (sprintId: string) => {
      const target = sprints.find((s) => s.id === sprintId);
      if (!target) return;
      const nextPlanned = sprints.find(
        (s) => s.projectId === target.projectId && s.id !== sprintId && s.status === 'planned'
      );
      const unfinishedCount = tasks.filter(
        (t) => t.sprintId === sprintId && !t.completed && t.status !== 'done'
      ).length;

      setSprints((prev) =>
        prev.map((s) => (s.id === sprintId ? { ...s, status: 'completed' } : s))
      );
      if (unfinishedCount > 0) {
        setTasks((prev) =>
          prev.map((t) => {
            if (t.sprintId !== sprintId || t.completed || t.status === 'done') return t;
            return {
              ...t,
              sprintId: nextPlanned ? nextPlanned.id : undefined,
              status: nextPlanned ? t.status : 'backlog',
            };
          })
        );
      }
      showToast(
        `${target.name} completed`,
        unfinishedCount > 0
          ? `Moved ${unfinishedCount} unfinished issue(s) to ${nextPlanned ? nextPlanned.name : 'Backlog'}.`
          : 'All sprint issues were completed.',
        'success'
      );
    },
    [sprints, tasks, showToast]
  );

  const createSprint = useCallback(
    (projectId: string, name: string, goal?: string) => {
      const projSprints = sprints.filter((s) => s.projectId === projectId);
      const trimmedName = name.trim() || `Sprint ${projSprints.length + 1}`;
      const latestEnd = projSprints
        .map((s) => normalizeTaskDate(s.endDate))
        .filter(Boolean)
        .sort()
        .at(-1);
      const startDate = latestEnd ? addDaysIso(latestEnd, 1) : addDaysIso(WORKSPACE_TODAY_ISO, 14);
      const endDate = addDaysIso(startDate, 13);
      const newSprint: TaskSprint = {
        id: createUniqueId('spr'),
        projectId,
        name: trimmedName,
        goal: goal?.trim() || 'Upcoming sprint deliverables',
        startDate,
        endDate,
        status: 'planned',
      };
      setSprints((prev) => [...prev, newSprint]);
      showToast('Sprint created', `${trimmedName} added as a planned sprint.`, 'success');
    },
    [sprints, showToast]
  );

  const toggleTaskSubtask = useCallback(
    (taskId: string, subtaskId: string) => {
      const target = tasks.find((t) => t.id === taskId);
      if (!target || !canMutateTask(target)) {
        showToast('Access restricted', 'You do not have permission to update this task.', 'info');
        return;
      }
      setTasks((prev) =>
        prev.map((t) => {
          if (t.id !== taskId) return t;
          return {
            ...t,
            subtasks: (t.subtasks ?? []).map((st) =>
              st.id === subtaskId ? { ...st, done: !st.done } : st
            ),
          };
        })
      );
    },
    [tasks, canMutateTask, showToast]
  );

  const addTaskSubtask = useCallback(
    (taskId: string, title: string) => {
      const trimmed = title.trim();
      if (!trimmed) return;
      const target = tasks.find((t) => t.id === taskId);
      if (!target || !canMutateTask(target)) {
        showToast('Access restricted', 'You do not have permission to update this task.', 'info');
        return;
      }
      setTasks((prev) =>
        prev.map((t) => {
          if (t.id !== taskId) return t;
          return {
            ...t,
            subtasks: [
              ...(t.subtasks ?? []),
              { id: createUniqueId('sub'), title: trimmed, done: false },
            ],
          };
        })
      );
    },
    [tasks, canMutateTask, showToast]
  );

  const addTaskComment = useCallback(
    (taskId: string, content: string) => {
      const trimmed = content.trim();
      if (!trimmed) return;
      const target = tasks.find((t) => t.id === taskId);
      if (!target || !canMutateTask(target)) {
        showToast('Access restricted', 'You do not have permission to comment on this task.', 'info');
        return;
      }
      setTasks((prev) =>
        prev.map((t) => {
          if (t.id !== taskId) return t;
          return {
            ...t,
            comments: [
              ...(t.comments ?? []),
              {
                id: createUniqueId('cmt'),
                authorId: currentUserId,
                content: trimmed,
                timestamp: `Today ${nowTimeStr()}`,
              },
            ],
          };
        })
      );
    },
    [tasks, canMutateTask, currentUserId, showToast]
  );

  const convertMessageToTask = useCallback(
    (messageId: string) => {
      const target = messages.find((m) => m.id === messageId);
      if (!target) return;
      if (target.convertedTaskId) {
        setActiveModule('tasks');
        return;
      }
      const channel = channels.find((c) => c.id === target.channelId);
      const snippet = target.content.length > 74 ? `${target.content.slice(0, 74)}…` : target.content;
      const newTaskId = addTask({
        title: snippet,
        dueDate: addDaysIso(WORKSPACE_TODAY_ISO, 1),
        priority: target.urgent ? 'high' : 'medium',
        sourceType: 'chat',
        sourceLabel: channel ? channel.name : 'Chat',
        sourceModule: 'chat',
        sourceEntityId: target.channelId,
      });
      setMessages((prev) => prev.map((m) => (m.id === messageId ? { ...m, convertedTaskId: newTaskId } : m)));
      showToast('Converted to My Tasks', 'Synced live with your unified task list.', 'success');
    },
    [messages, channels, addTask, setActiveModule, showToast]
  );

  const openDmWithUser = useCallback(
    (userId: string) => {
      const existing = channels.find(
        (c) =>
          c.kind === 'dm' &&
          c.memberIds.includes(currentUserId) &&
          c.memberIds.includes(userId)
      );
      if (existing) {
        setActiveChannelId(existing.id);
        setAppMode('prototype');
        setActiveModuleState('chat');
        setStartDmOpen(false);
        return;
      }
      const user = getUserById(userId);
      const newChId = `dm-${currentUserId}-${userId}`;
      const newCh: ChatChannel = {
        id: newChId,
        name: user.name,
        kind: 'dm',
        unreadByUser: {},
        description: `Direct message between ${currentUser.name} and ${user.name}`,
        memberIds: [currentUserId, userId],
        dmUserId: userId,
      };
      setChannels((prev) => [newCh, ...prev]);
      setActiveChannelIdState(newChId);
      setAppMode('prototype');
      setActiveModuleState('chat');
      setStartDmOpen(false);
    },
    [channels, currentUserId, currentUser.name, getUserById, setActiveChannelId]
  );

  // Mail Actions
  const setMailFolder = useCallback(
    (folder: MailFolder) => {
      setMailFolderState(folder);
      const matching = emails.filter(
        (e) =>
          canViewEmail(currentUser, e) &&
          (folder === 'starred' ? e.starred : e.folder === folder)
      );
      setActiveEmailIdState(matching[0]?.id ?? null);
    },
    [emails, currentUser]
  );

  const setActiveEmailId = useCallback((id: string | null) => {
    setActiveEmailIdState(id);
    if (id) {
      setEmails((prev) => prev.map((e) => (e.id === id ? { ...e, unread: false } : e)));
    }
  }, []);

  const openComposeMail = useCallback((toEmail = '', subject = '') => {
    setComposeMailTo(toEmail);
    setComposeMailSubject(subject);
    setAppMode('prototype');
    setActiveModuleState('mail');
    setComposeMailOpen(true);
  }, []);

  const sendEmail = useCallback(
    (input: { to: string; subject: string; body: string }) => {
      const to = input.to.trim();
      const subject = input.subject.trim() || '(No Subject)';
      const body = input.body.trim();
      if (!to || !body) return;

      const baseId = createUniqueId('mail');
      const created: EmailMessage = {
        id: baseId,
        ownerId: currentUser.id,
        folder: 'sent',
        fromName: currentUser.name,
        fromEmail: currentUser.email,
        toEmail: to,
        subject,
        preview: body.replace(/\s+/g, ' ').slice(0, 120),
        body,
        timestamp: nowTimeStr(),
        unread: false,
        starred: false,
        labels: ['Sent'],
      };
      const internalRecipient = users.find(
        (u) =>
          u.email.toLowerCase() === to.toLowerCase() && u.id !== currentUser.id
      );
      const deliveredInboxCopy: EmailMessage | null = internalRecipient
        ? {
            ...created,
            id: `${baseId}-rx`,
            ownerId: internalRecipient.id,
            folder: 'inbox',
            unread: true,
            labels: [currentUser.departmentName],
          }
        : null;
      setEmails((prev) =>
        deliveredInboxCopy
          ? [created, deliveredInboxCopy, ...prev]
          : [created, ...prev]
      );
      setComposeMailOpen(false);
      setComposeMailTo('');
      setComposeMailSubject('');
      setMailFolderState('sent');
      setActiveEmailIdState(created.id);
      toast.success('Email sent', { description: `Delivered to ${to} via Achilles Mail.` });
    },
    [currentUser.departmentName, currentUser.email, currentUser.id, currentUser.name, users]
  );

  const replyToEmail = useCallback(
    (emailId: string, body: string) => {
      const trimmed = body.trim();
      if (!trimmed) return;
      setEmails((prev) =>
        prev.map((e) => {
          if (e.id !== emailId) return e;
          const nextReplies = [
            ...(e.threadReplies ?? []),
            {
              id: createUniqueId('mr'),
              fromName: currentUser.name,
              fromEmail: currentUser.email,
              timestamp: nowTimeStr(),
              body: trimmed,
            },
          ];
          return { ...e, unread: false, threadReplies: nextReplies };
        })
      );
      toast.success('Reply sent', { description: 'Thread updated in real time.' });
    },
    [currentUser.email, currentUser.name]
  );

  const toggleStarEmail = useCallback((emailId: string) => {
    setEmails((prev) => prev.map((e) => (e.id === emailId ? { ...e, starred: !e.starred } : e)));
  }, []);

  const archiveEmail = useCallback((emailId: string) => {
    setEmails((prev) =>
      prev.map((e) => (e.id === emailId ? { ...e, folder: 'archive', unread: false } : e))
    );
    toast.info('Email archived', { description: 'Moved out of Inbox to Archive.' });
  }, []);

  const markEmailRead = useCallback((emailId: string, unread = false) => {
    setEmails((prev) => prev.map((e) => (e.id === emailId ? { ...e, unread } : e)));
  }, []);

  const convertEmailToTask = useCallback(
    (emailId: string) => {
      const target = emails.find((e) => e.id === emailId);
      if (!target) return;
      if (!canViewEmail(currentUser, target) || currentUser.orgRole === 'guest') {
        appendAudit(
          'PERMISSION',
          'EMAIL_TO_TASK_DENIED',
          target.subject,
          `${currentUser.name} attempted to convert an email to a workspace task without permission.`,
          'BLOCKED'
        );
        showToast(
          'Action restricted',
          'Guest accounts cannot convert emails into internal workspace tasks.',
          'info'
        );
        return;
      }
      if (target.convertedTaskId) {
        setActiveModule('tasks');
        return;
      }
      const taskId = addTask({
        title: `Email follow-up: ${target.subject}`,
        dueDate: addDaysIso(WORKSPACE_TODAY_ISO, 1),
        priority: 'high',
        sourceType: 'mail',
        sourceLabel: `Mail · ${target.fromName}`,
        sourceModule: 'mail',
        sourceEntityId: target.id,
      });
      setEmails((prev) => prev.map((e) => (e.id === emailId ? { ...e, convertedTaskId: taskId } : e)));
      toast.success('Email converted to Task', {
        description: 'Added to My Tasks with traceable source link.',
      });
    },
    [emails, currentUser, appendAudit, showToast, addTask, setActiveModule]
  );

  const shareEmailToChat = useCallback(
    (emailId: string, targetChannelId?: string) => {
      const target = emails.find((e) => e.id === emailId);
      if (!target || !canViewEmail(currentUser, target)) return;

      const requestedChannel = targetChannelId
        ? channels.find((c) => c.id === targetChannelId && canViewChannel(currentUser, c))
        : undefined;
      const firstViewableTeamChannel = channels.find(
        (c) => canViewChannel(currentUser, c) && c.kind === 'channel' && !/general/i.test(c.name)
      );
      const firstViewableGroup = channels.find(
        (c) => canViewChannel(currentUser, c) && c.kind === 'channel'
      );
      const firstViewable = channels.find((c) => canViewChannel(currentUser, c));
      const destChannel =
        requestedChannel ?? firstViewableTeamChannel ?? firstViewableGroup ?? firstViewable;

      if (!destChannel) {
        showToast(
          'No accessible channel',
          'You do not have a shared channel to post this email to.',
          'info'
        );
        return;
      }

      const msg: ChatMessage = {
        id: createUniqueId('msg-mail'),
        channelId: destChannel.id,
        senderId: currentUserId,
        timestamp: nowTimeStr(),
        content: `Forwarded from Mail — **${target.subject}** (${target.fromName} <${target.fromEmail}>):\n"${target.preview}"`,
      };
      setMessages((prev) => [...prev, msg]);
      setChannels((prev) =>
        prev.map((c) => {
          if (c.id !== destChannel.id) return c;
          const nextUnread = { ...c.unreadByUser };
          for (const memberId of c.memberIds) {
            nextUnread[memberId] =
              memberId === currentUserId ? 0 : (nextUnread[memberId] ?? 0) + 1;
          }
          return { ...c, unreadByUser: nextUnread };
        })
      );
      setActiveChannelIdState(destChannel.id);
      setAppMode('prototype');
      setActiveModuleState('chat');
      const channelLabel =
        destChannel.kind === 'channel' ? `#${destChannel.name}` : destChannel.name;
      toast.success(`Shared to ${channelLabel}`, {
        description: 'Email context posted for team discussion.',
      });
    },
    [emails, channels, currentUser, currentUserId, showToast]
  );

  const toggleCalendarLayer = useCallback((layer: CalendarLayer) => {
    setCalendarLayers((prev) => ({ ...prev, [layer]: !prev[layer] }));
  }, []);

  const updateOrganizationCalendarSettings = useCallback(
    (patch: Partial<OrganizationCalendarSettings>): boolean => {
      if (!isOrgAdmin(currentUser)) {
        appendAudit(
          'PERMISSION',
          'ORG_CALENDAR_SETTINGS_DENIED',
          organization.name,
          `${currentUser.name} attempted to update organization calendar settings without admin privileges.`,
          'BLOCKED'
        );
        showToast(
          'Permission required',
          'Only Organization Owners and Admins can configure calendar working hours and holidays.',
          'info'
        );
        return false;
      }

      const prev = organization.calendarSettings;
      const rawDays = Array.isArray(patch.workingDays)
        ? Array.from(
            new Set(
              patch.workingDays.filter(
                (d) => Number.isInteger(d) && d >= 0 && d <= 6
              )
            )
          ).sort((a, b) => a - b)
        : prev.workingDays;
      const workingDays = rawDays.length > 0 ? rawDays : prev.workingDays;

      const rawStart =
        typeof patch.workStartHour === 'number' && Number.isFinite(patch.workStartHour)
          ? Math.round(patch.workStartHour)
          : prev.workStartHour;
      const workStartHour = Math.max(6, Math.min(12, rawStart));

      const rawEnd =
        typeof patch.workEndHour === 'number' && Number.isFinite(patch.workEndHour)
          ? Math.round(patch.workEndHour)
          : prev.workEndHour;
      const workEndHour = Math.max(workStartHour + 3, Math.min(22, rawEnd));

      const weekStartsOn: 0 | 1 =
        patch.weekStartsOn === 0 || patch.weekStartsOn === 1
          ? patch.weekStartsOn
          : prev.weekStartsOn;

      const holidays = Array.isArray(patch.holidays)
        ? patch.holidays
            .filter(
              (h) =>
                Boolean(h) &&
                /^\d{4}-\d{2}-\d{2}$/.test(h.date) &&
                Boolean(h.name?.trim())
            )
            .map((h) => ({
              id: h.id?.trim() || createUniqueId('hol'),
              date: h.date.trim(),
              name: h.name.trim(),
              kind: h.kind === 'public' ? ('public' as const) : ('company' as const),
            }))
        : prev.holidays;

      const nextSettings: OrganizationCalendarSettings = {
        workingDays,
        workStartHour,
        workEndHour,
        weekStartsOn,
        holidays,
      };

      setOrganization((org) => ({
        ...org,
        calendarSettings: nextSettings,
      }));

      appendAudit(
        'CALENDAR',
        'ORG_CALENDAR_SETTINGS_UPDATED',
        organization.name,
        `${currentUser.name} updated organization calendar settings (${formatWorkingDaysLabel(workingDays)} · ${formatHour(workStartHour)}–${formatHour(workEndHour)} · ${holidays.length} holidays).`,
        'ALLOWED'
      );
      showToast(
        'Calendar settings updated',
        `${formatWorkingDaysLabel(workingDays)} · ${formatHour(workStartHour)}–${formatHour(workEndHour)} (${holidays.length} holidays).`,
        'success'
      );
      return true;
    },
    [currentUser, organization.name, organization.calendarSettings, appendAudit, showToast]
  );

  const addCalendarEvent = useCallback(
    (
      ev: Omit<CalendarEvent, 'id' | 'date' | 'dayIndex'> & {
        date?: string;
        dayIndex?: number;
        roomId?: string;
      },
      options?: { skipToast?: boolean }
    ): boolean => {
      const isGuest = currentUser.orgRole === 'guest';
      const safeLayer: CalendarLayer =
        isGuest && ev.layer === 'rooms' ? 'personal' : ev.layer;
      if (isGuest && ev.layer === 'rooms') {
        appendAudit(
          'PERMISSION',
          'CALENDAR_ROOM_BOOKING_BLOCKED',
          ev.title,
          `${currentUser.name} attempted to book an internal Meeting Room as an external guest; downgraded to personal layer.`,
          'BLOCKED'
        );
      }

      const resolvedDate =
        ev.date && /^\d{4}-\d{2}-\d{2}$/.test(ev.date.trim())
          ? ev.date.trim()
          : typeof ev.dayIndex === 'number' && Number.isFinite(ev.dayIndex)
            ? getWeekDates(getTodayIso(), 1)[
                Math.max(0, Math.min(6, Math.round(ev.dayIndex)))
              ] ?? getTodayIso()
            : calendarSelectedDate || getTodayIso();

      const { workStartHour, workEndHour } = organization.calendarSettings;
      const clampedSlot = clampEventSlot(
        ev.startHour,
        ev.durationHours,
        workStartHour,
        workEndHour
      );

      let resolvedRoomId = ev.roomId?.trim() || undefined;
      let resolvedLocation = ev.location?.trim() || undefined;

      if (resolvedRoomId) {
        if (isGuest) {
          appendAudit(
            'PERMISSION',
            'CALENDAR_ROOM_BOOKING_BLOCKED',
            ev.title,
            `${currentUser.name} attempted to book meeting room (${resolvedRoomId}) as an external guest.`,
            'BLOCKED'
          );
          showToast(
            'Room booking restricted',
            'External guests cannot book internal meeting rooms.',
            'info'
          );
          return false;
        }

        const room = meetingRooms.find((r) => r.id === resolvedRoomId);
        if (!room) {
          showToast('Room unavailable', 'Selected meeting room was not found.', 'info');
          return false;
        }

        const conflicts = getRoomConflicts(
          calendarEvents,
          resolvedRoomId,
          resolvedDate,
          clampedSlot.startHour,
          clampedSlot.durationHours
        );
        if (conflicts.length > 0) {
          const timeRange = `${formatHour(clampedSlot.startHour)}–${formatHour(
            clampedSlot.startHour + clampedSlot.durationHours
          )}`;
          showToast(
            'Room conflict',
            `${room.name} is already booked during ${timeRange}.`,
            'info'
          );
          appendAudit(
            'CALENDAR',
            'ROOM_BOOKING_CONFLICT',
            ev.title,
            `${currentUser.name} attempted to book ${room.name} on ${resolvedDate} (${timeRange}), conflicting with "${conflicts[0].title}".`,
            'BLOCKED'
          );
          return false;
        }

        if (!resolvedLocation) {
          resolvedLocation = `${room.name} (${room.floor})`;
        }
      }

      const allowedGuestIds = isGuest
        ? getCollaboratorIdsForGuest(currentUser, channels, projects, spaces, teams)
        : null;
      const validUserIds = new Set(users.map((u) => u.id));
      const safeAttendees = isGuest
        ? Array.from(
            new Set([
              currentUser.id,
              ...ev.attendeeIds.filter(
                (id) => validUserIds.has(id) && allowedGuestIds?.has(id)
              ),
            ])
          )
        : Array.from(
            new Set([
              currentUser.id,
              ...ev.attendeeIds.filter((id) => validUserIds.has(id)),
            ])
          );

      const compatDayIndex =
        typeof ev.dayIndex === 'number' && Number.isFinite(ev.dayIndex)
          ? Math.max(0, Math.min(6, Math.round(ev.dayIndex)))
          : getCompatDayIndex(resolvedDate);

      const created: CalendarEvent = {
        ...ev,
        id: createUniqueId('ev'),
        layer: safeLayer,
        date: resolvedDate,
        dayIndex: compatDayIndex,
        startHour: clampedSlot.startHour,
        durationHours: clampedSlot.durationHours,
        location: resolvedLocation,
        roomId: resolvedRoomId,
        attendeeIds: safeAttendees,
      };
      setCalendarEvents((prev) => [...prev, created]);
      setCalendarLayers((prev) =>
        prev[safeLayer] ? prev : { ...prev, [safeLayer]: true }
      );
      appendAudit(
        'CALENDAR',
        'CALENDAR_EVENT_CREATED',
        created.title,
        `${currentUser.name} scheduled "${created.title}" (${safeLayer} layer · ${resolvedDate} · ${formatHour(created.startHour)} · ${safeAttendees.length} attendees${resolvedRoomId ? ` · room=${resolvedRoomId}` : ''}).`,
        'ALLOWED'
      );
      if (!options?.skipToast) {
        showToast(
          'Calendar event scheduled',
          `${created.title} added on ${formatShortDate(resolvedDate)}.`,
          ev.isAiScheduled ? 'ai' : 'success'
        );
      }
      return true;
    },
    [
      currentUser,
      calendarSelectedDate,
      organization.calendarSettings,
      meetingRooms,
      calendarEvents,
      channels,
      projects,
      spaces,
      teams,
      users,
      appendAudit,
      showToast,
    ]
  );

  const createMeeting = useCallback(
    (input: {
      title: string;
      status: 'live' | 'upcoming';
      timeLabel: string;
      participantIds: string[];
      agendaNotes?: string;
      addToCalendar?: boolean;
      date?: string;
      dayIndex?: number;
      startHour?: number;
    }): MeetingRecord | null => {
      const trimmedTitle = input.title.trim() || 'Untitled Meeting';
      if (currentUser.orgRole === 'guest') {
        appendAudit(
          'PERMISSION',
          'MEETING_CREATE_DENIED',
          trimmedTitle,
          `${currentUser.name} attempted to host a video room as an external guest.`,
          'BLOCKED'
        );
        showToast(
          'Action restricted',
          'External guests cannot host internal video rooms.',
          'info'
        );
        return null;
      }

      const validUserIds = new Set(users.map((u) => u.id));
      const participantIds = Array.from(
        new Set([
          currentUser.id,
          ...input.participantIds.filter((id) => validUserIds.has(id)),
        ])
      );
      const isLive = input.status === 'live';
      const trimmedNotes = input.agendaNotes?.trim();

      const created: MeetingRecord = {
        id: createUniqueId('mtg'),
        title: trimmedTitle,
        status: input.status,
        timeLabel:
          input.timeLabel.trim() ||
          (isLive ? `Live Now · Started ${nowTimeStr()}` : 'Scheduled · Upcoming'),
        hostId: currentUser.id,
        participantIds,
        duration: isLive ? '00:01' : '45m',
        transcript: isLive
          ? [
              {
                id: createUniqueId('tr'),
                speakerId: currentUser.id,
                timestamp: `${nowTimeStr()}:05`,
                text: trimmedNotes
                  ? `Room opened. Kickoff agenda: ${trimmedNotes}`
                  : `Video room opened for "${trimmedTitle}". AI live notes and transcript capture are active.`,
              },
            ]
          : [],
        executiveSummary:
          trimmedNotes ||
          (isLive
            ? `Live workspace room started by ${currentUser.name}. Copilot is capturing speaker-tagged notes and action items.`
            : `Upcoming meeting scheduled by ${currentUser.name}. Copilot AI notes will activate automatically when the room goes live.`),
        keyDecisions: [],
        actionItems: [],
      };

      setMeetings((prev) => [created, ...prev]);
      setActiveMeetingId(created.id);

      if (input.addToCalendar) {
        const resolvedDate =
          input.date && /^\d{4}-\d{2}-\d{2}$/.test(input.date.trim())
            ? input.date.trim()
            : typeof input.dayIndex === 'number' && Number.isFinite(input.dayIndex)
              ? getWeekDates(getTodayIso(), 1)[
                  Math.max(0, Math.min(6, Math.round(input.dayIndex)))
                ] ?? getTodayIso()
              : calendarSelectedDate || getTodayIso();

        addCalendarEvent(
          {
            title: created.title,
            layer: participantIds.length > 1 ? 'team' : 'personal',
            date: resolvedDate,
            dayIndex: input.dayIndex,
            startHour: input.startHour ?? 14,
            durationHours: 1,
            location: isLive ? 'Achilles Video Room · Live' : 'Achilles Video Room',
            meetingId: created.id,
            attendeeIds: participantIds,
            color: 'blue',
          },
          { skipToast: true }
        );
      }

      appendAudit(
        'WORKSPACE',
        'MEETING_CREATED',
        created.title,
        `${currentUser.name} ${isLive ? 'started live video room' : 'scheduled upcoming meeting'} "${created.title}" (${participantIds.length} participants${input.addToCalendar ? ', linked to Calendar' : ''}).`,
        'ALLOWED'
      );
      showToast(
        isLive ? 'Live meeting started' : 'Meeting scheduled',
        input.addToCalendar
          ? `"${created.title}" added to Meetings & Calendar.`
          : `"${created.title}" is ready in Meetings.`,
        'success'
      );
      return created;
    },
    [currentUser, users, calendarSelectedDate, appendAudit, showToast, addCalendarEvent]
  );

  const startMeeting = useCallback(
    (meetingId: string) => {
      const mtg = meetings.find((m) => m.id === meetingId);
      if (!mtg) return;
      if (!canViewMeeting(currentUser, mtg) || currentUser.orgRole === 'guest') {
        appendAudit(
          'PERMISSION',
          'MEETING_START_DENIED',
          mtg.title,
          `${currentUser.name} attempted to start a video room without authorization.`,
          'BLOCKED'
        );
        showToast(
          'Action restricted',
          'You do not have permission to start this meeting room.',
          'info'
        );
        return;
      }
      if (mtg.status === 'live') return;

      const kickoffTime = nowTimeStr();
      setMeetings((prev) =>
        prev.map((m) => {
          if (m.id !== meetingId) return m;
          const nextTranscript =
            m.transcript.length > 0
              ? m.transcript
              : [
                  {
                    id: createUniqueId('tr'),
                    speakerId: currentUser.id,
                    timestamp: `${kickoffTime}:05`,
                    text: `Video room started for "${m.title}". AI live notes and transcript capture are active.`,
                  },
                ];
          return {
            ...m,
            status: 'live',
            timeLabel: `Live Now · Started ${kickoffTime}`,
            duration: '00:01',
            transcript: nextTranscript,
          };
        })
      );
      setActiveMeetingId(meetingId);
      appendAudit(
        'WORKSPACE',
        'MEETING_STARTED',
        mtg.title,
        `${currentUser.name} transitioned "${mtg.title}" from ${mtg.status} to live.`,
        'ALLOWED'
      );
      showToast('Meeting started', `"${mtg.title}" is now live.`, 'success');
    },
    [meetings, currentUser, appendAudit, showToast]
  );

  const endMeeting = useCallback(
    (meetingId: string) => {
      const mtg = meetings.find((m) => m.id === meetingId);
      if (!mtg) return;
      if (!canViewMeeting(currentUser, mtg) || currentUser.orgRole === 'guest') {
        appendAudit(
          'PERMISSION',
          'MEETING_END_DENIED',
          mtg.title,
          `${currentUser.name} attempted to end a live meeting without authorization.`,
          'BLOCKED'
        );
        showToast(
          'Action restricted',
          'You do not have permission to end this meeting room.',
          'info'
        );
        return;
      }
      if (mtg.status !== 'live') return;

      const endTime = nowTimeStr();
      setMeetings((prev) =>
        prev.map((m) => {
          if (m.id !== meetingId) return m;
          const nextDuration = !m.duration || m.duration === '00:01' ? '12m' : m.duration;
          const nextSummary =
            m.executiveSummary.trim() ||
            `Recorded summary for "${m.title}" with ${m.participantIds.length} participants.`;
          const nextDecisions =
            m.keyDecisions.length > 0
              ? m.keyDecisions
              : ['Reviewed agenda items and captured follow-up owners.'];
          return {
            ...m,
            status: 'recorded',
            timeLabel: `Recorded · Ended ${endTime}`,
            duration: nextDuration,
            executiveSummary: nextSummary,
            keyDecisions: nextDecisions,
          };
        })
      );
      appendAudit(
        'WORKSPACE',
        'MEETING_ENDED',
        mtg.title,
        `${currentUser.name} ended live meeting "${mtg.title}" and saved AI minutes.`,
        'ALLOWED'
      );
      showToast('Meeting ended', `"${mtg.title}" saved to Recorded meetings.`, 'success');
    },
    [meetings, currentUser, appendAudit, showToast]
  );

  const pushMeetingActionToTasks = useCallback(
    (meetingId: string, actionItemId: string) => {
      const mtg = meetings.find((m) => m.id === meetingId);
      const item = mtg?.actionItems.find((a) => a.id === actionItemId);
      if (!mtg || !item) return;
      if (!canViewMeeting(currentUser, mtg) || currentUser.orgRole === 'guest') {
        appendAudit(
          'PERMISSION',
          'MEETING_ACTION_PUSH_DENIED',
          mtg.title,
          `${currentUser.name} attempted to push a meeting action item into workspace tasks without authorization.`,
          'BLOCKED'
        );
        showToast(
          'Action restricted',
          'External guest accounts cannot push meeting action items into internal task queues.',
          'info'
        );
        return;
      }
      if (item.pushedTaskId) {
        showToast('Already in My Tasks', 'This meeting action item is already synced.', 'info');
        return;
      }
      const preferredProjId = mtg.projectId;
      const preferredProj = preferredProjId
        ? projects.find((p) => p.id === preferredProjId && canViewProject(currentUser, p, teams))
        : undefined;
      const fallbackProj = projects.find(
        (p) => p.status !== 'archived' && canViewProject(currentUser, p, teams)
      );
      const resolvedProjectId = preferredProj?.id ?? fallbackProj?.id;

      const taskId = addTask({
        title: item.title,
        dueDate: normalizeTaskDate(item.dueDate) || addDaysIso(WORKSPACE_TODAY_ISO, 1),
        priority: 'high',
        projectId: resolvedProjectId,
        sourceType: 'meetings',
        sourceLabel: mtg.title.slice(0, 26),
        sourceModule: 'meetings',
        sourceEntityId: mtg.id,
      });
      setMeetings((prev) =>
        prev.map((m) =>
          m.id === meetingId
            ? {
                ...m,
                actionItems: m.actionItems.map((a) =>
                  a.id === actionItemId ? { ...a, pushedTaskId: taskId } : a
                ),
              }
            : m
        )
      );
      showToast('Pushed to My Tasks', `"${item.title.slice(0, 42)}..." added from AI Minutes.`, 'ai');
    },
    [meetings, currentUser, projects, teams, appendAudit, addTask, showToast]
  );

  const normalizeTeamHandle = useCallback((raw: string, fallbackName?: string) => {
    const clean = (val: string) =>
      val
        .trim()
        .toLowerCase()
        .replace(/^@+/, '')
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 24);
    return clean(raw) || (fallbackName ? clean(fallbackName) : '') || 'team';
  }, []);

  const createSpace = useCallback(
    (input: CreateSpaceInput): WorkspaceSpace => {
      const id = createUniqueId('space');
      const trimmedName = input.name.trim() || 'Untitled Space';
      const resolvedIcon: WorkspaceSpace['icon'] =
        input.icon ??
        (input.visibility === 'company'
          ? 'book'
          : input.visibility === 'private'
            ? 'lock'
            : 'users');

      const linkedTeam =
        input.visibility === 'team' && input.teamId
          ? teams.find((t) => t.id === input.teamId)
          : undefined;
      const defaultAccess =
        input.defaultAccess ?? (input.visibility === 'company' ? 'view' : 'edit');
      const managerIds =
        input.managerIds && input.managerIds.length > 0
          ? Array.from(new Set(input.managerIds))
          : Array.from(
              new Set(linkedTeam ? [currentUserId, linkedTeam.leadId] : [currentUserId])
            );
      const memberIds =
        input.visibility === 'private'
          ? Array.from(new Set([currentUserId, ...managerIds, ...(input.memberIds ?? [])]))
          : undefined;

      const space: WorkspaceSpace = {
        id,
        name: trimmedName,
        description:
          input.description.trim() ||
          (input.visibility === 'company'
            ? 'Shared company-wide docs, guides, and workspace assets.'
            : input.visibility === 'private'
              ? 'Restricted private space for invited collaborators.'
              : 'Dedicated team space for specs, docs, and Base tables.'),
        visibility: input.visibility,
        defaultAccess,
        teamId: input.visibility === 'team' ? input.teamId : undefined,
        managerIds,
        memberIds,
        icon: resolvedIcon,
      };

      setSpaces((prev) => [...prev, space]);
      if (space.visibility === 'team' && space.teamId) {
        setTeams((prev) =>
          prev.map((t) =>
            t.id === space.teamId && !t.defaultSpaceId
              ? { ...t, defaultSpaceId: space.id }
              : t
          )
        );
      }

      appendAudit(
        'PERMISSION',
        'SPACE_CREATED',
        space.name,
        `Created ${space.visibility} Space (default=${space.defaultAccess})${linkedTeam ? ` linked to ${linkedTeam.name}` : ''}.`,
        'ALLOWED'
      );
      showToast(
        'Space created',
        `"${space.name}" added to Workspace Spaces.`,
        'success'
      );
      return space;
    },
    [teams, currentUserId, appendAudit, showToast]
  );

  const updateSpace = useCallback(
    (spaceId: string, patch: UpdateSpaceInput) => {
      const existing = spaces.find((s) => s.id === spaceId);
      if (!existing) return;
      if (!canManageSpace(currentUser, existing, teams)) {
        appendAudit(
          'PERMISSION',
          'SPACE_UPDATE_DENIED',
          existing.name,
          `${currentUser.name} attempted to update Space "${existing.name}" without management permission.`,
          'BLOCKED'
        );
        showToast(
          'Access restricted',
          'Only Space Managers, Team Leads, or Org Admins can edit Space settings.',
          'info'
        );
        return;
      }

      const nextName = patch.name !== undefined ? patch.name.trim() || existing.name : existing.name;
      const nextDescription =
        patch.description !== undefined ? patch.description.trim() : existing.description;
      const nextVisibility = patch.visibility ?? existing.visibility;
      const nextDefaultAccess = patch.defaultAccess ?? existing.defaultAccess;
      const nextTeamId =
        nextVisibility === 'team'
          ? 'teamId' in patch
            ? patch.teamId || undefined
            : existing.teamId
          : undefined;
      const nextManagerIds =
        patch.managerIds !== undefined
          ? Array.from(new Set(patch.managerIds.length > 0 ? patch.managerIds : existing.managerIds))
          : existing.managerIds;
      const nextMemberIds =
        nextVisibility === 'private'
          ? Array.from(
              new Set(
                patch.memberIds !== undefined
                  ? [...nextManagerIds, ...patch.memberIds]
                  : existing.memberIds && existing.memberIds.length > 0
                    ? existing.memberIds
                    : [currentUserId, ...nextManagerIds]
              )
            )
          : undefined;
      const nextIcon = patch.icon ?? existing.icon;

      setSpaces((prev) =>
        prev.map((s) =>
          s.id === spaceId
            ? {
                ...s,
                name: nextName,
                description: nextDescription,
                visibility: nextVisibility,
                defaultAccess: nextDefaultAccess,
                teamId: nextTeamId,
                managerIds: nextManagerIds,
                memberIds: nextMemberIds,
                icon: nextIcon,
              }
            : s
        )
      );

      if (nextName !== existing.name) {
        setAssets((prev) =>
          prev.map((a) =>
            a.spaceId === spaceId
              ? {
                  ...a,
                  wikiSpace: nextName,
                  folder: a.folder === existing.name ? nextName : a.folder,
                }
              : a
          )
        );
      }

      const linkedTeam = nextTeamId ? teams.find((t) => t.id === nextTeamId) : undefined;
      appendAudit(
        'PERMISSION',
        'SPACE_UPDATED',
        nextName,
        `Updated Space settings (${nextVisibility} · default=${nextDefaultAccess}${linkedTeam ? ` · ${linkedTeam.name}` : ''}).`,
        'ALLOWED'
      );
      showToast('Space updated', `"${nextName}" settings saved.`, 'success');
    },
    [spaces, currentUser, teams, currentUserId, appendAudit, showToast]
  );

  const deleteSpace = useCallback(
    (spaceId: string, fallbackSpaceId?: string) => {
      const existing = spaces.find((s) => s.id === spaceId);
      if (!existing) return;
      if (!canManageSpace(currentUser, existing, teams)) {
        appendAudit(
          'PERMISSION',
          'SPACE_DELETE_DENIED',
          existing.name,
          `${currentUser.name} attempted to delete Space "${existing.name}" without management permission.`,
          'BLOCKED'
        );
        showToast(
          'Access restricted',
          'Only Space Managers, Team Leads, or Org Admins can delete this Space.',
          'info'
        );
        return;
      }

      const fallbackSpace =
        fallbackSpaceId && fallbackSpaceId !== spaceId
          ? spaces.find((s) => s.id === fallbackSpaceId)
          : undefined;
      if (
        fallbackSpaceId &&
        (!fallbackSpace ||
          !canViewSpace(currentUser, fallbackSpace, teams) ||
          !canEditInSpace(currentUser, fallbackSpace, teams))
      ) {
        appendAudit(
          'PERMISSION',
          'SPACE_DELETE_DENIED',
          existing.name,
          `${currentUser.name} attempted to migrate files from "${existing.name}" into an unauthorized fallback Space.`,
          'BLOCKED'
        );
        showToast('Access restricted', 'You cannot move files into the selected fallback Space.', 'info');
        return;
      }
      const spaceAssets = assets.filter((a) => a.spaceId === spaceId);
      const movedCount = spaceAssets.length;
      const allOwnedByCurrentUser =
        movedCount > 0 && spaceAssets.every((a) => a.ownerId === currentUser.id);
      const singleExternalOwner =
        !allOwnedByCurrentUser &&
        movedCount > 0 &&
        new Set(spaceAssets.map((a) => a.ownerId)).size === 1
          ? getUserById(spaceAssets[0].ownerId).name
          : null;

      setAssets((prev) =>
        prev.map((a) => {
          if (a.spaceId !== spaceId) return a;
          if (fallbackSpace) {
            return {
              ...a,
              spaceId: fallbackSpace.id,
              wikiSpace: fallbackSpace.name,
              folder: fallbackSpace.name,
              driveSection: fallbackSpace.visibility === 'private' ? 'my-drive' : 'shared-drives',
            };
          }
          return {
            ...a,
            spaceId: undefined,
            wikiSpace: undefined,
            folder: 'My Drive',
            driveSection: 'my-drive',
          };
        })
      );

      setTeams((prev) =>
        prev.map((t) => (t.defaultSpaceId === spaceId ? { ...t, defaultSpaceId: undefined } : t))
      );

      setSpaces((prev) => prev.filter((s) => s.id !== spaceId));

      if (selectedSpaceId === spaceId) {
        setSelectedSpaceId(null);
        setDriveSection((prev) => (prev === 'wiki' ? 'all' : prev));
      }

      const unspacedAuditDetail =
        movedCount === 0
          ? 'Deleted empty Space.'
          : allOwnedByCurrentUser
            ? `Deleted Space; moved ${movedCount} file(s) to your My Drive.`
            : singleExternalOwner
              ? `Deleted Space; returned ${movedCount} file(s) to ${singleExternalOwner}'s My Drive.`
              : `Deleted Space; returned ${movedCount} file(s) to each owner's My Drive.`;
      const unspacedToastDetail =
        movedCount === 0
          ? `"${existing.name}" removed.`
          : allOwnedByCurrentUser
            ? `"${existing.name}" removed. ${movedCount} file(s) moved to your My Drive.`
            : singleExternalOwner
              ? `"${existing.name}" removed. ${movedCount} file(s) returned to ${singleExternalOwner}'s My Drive.`
              : `"${existing.name}" removed. ${movedCount} file(s) returned to each owner's My Drive.`;

      appendAudit(
        'PERMISSION',
        'SPACE_DELETED',
        existing.name,
        fallbackSpace
          ? `Deleted Space; moved ${movedCount} file(s) to "${fallbackSpace.name}".`
          : unspacedAuditDetail,
        'RECORDED'
      );
      showToast(
        'Space deleted',
        fallbackSpace
          ? `"${existing.name}" removed. Files moved to ${fallbackSpace.name}.`
          : unspacedToastDetail,
        'info'
      );
    },
    [spaces, currentUser, teams, assets, selectedSpaceId, getUserById, appendAudit, showToast]
  );

  const moveAssetToSpace = useCallback(
    (assetId: string, targetSpaceId: string | null) => {
      const asset = assets.find((a) => a.id === assetId);
      if (!asset) return;

      if (!canMoveAsset(currentUser, asset, spaces, teams)) {
        appendAudit(
          'PERMISSION',
          'ASSET_MOVE_DENIED',
          asset.title,
          `User ${currentUser.name} attempted to move "${asset.title}" without edit/move permission.`,
          'BLOCKED'
        );
        showToast('Access denied', 'You do not have permission to move this file.', 'info');
        return;
      }

      const targetSpace = targetSpaceId ? spaces.find((s) => s.id === targetSpaceId) : undefined;
      if (targetSpaceId && !targetSpace) return;
      if (!targetSpace && asset.ownerId !== currentUser.id) {
        const sourceSpace = asset.spaceId
          ? spaces.find((s) => s.id === asset.spaceId)
          : undefined;
        if (!sourceSpace || !canManageSpace(currentUser, sourceSpace, teams)) {
          appendAudit(
            'PERMISSION',
            'ASSET_REMOVE_FROM_SPACE_DENIED',
            asset.title,
            `User ${currentUser.name} attempted to remove "${asset.title}" from Space without Space Manager permission.`,
            'BLOCKED'
          );
          showToast(
            'Access restricted',
            'Only the file owner or a Space Manager can remove another user’s file from a Space.',
            'info'
          );
          return;
        }
      }
      if (
        targetSpace &&
        (!canViewSpace(currentUser, targetSpace, teams) ||
          !canEditInSpace(currentUser, targetSpace, teams))
      ) {
        appendAudit(
          'PERMISSION',
          'ASSET_MOVE_DENIED',
          asset.title,
          `User ${currentUser.name} attempted to move "${asset.title}" into restricted Space "${targetSpace.name}".`,
          'BLOCKED'
        );
        showToast('Access denied', `You cannot add files to "${targetSpace.name}".`, 'info');
        return;
      }

      setAssets((prev) =>
        prev.map((a) => {
          if (a.id !== assetId) return a;
          if (targetSpace) {
            return {
              ...a,
              spaceId: targetSpace.id,
              wikiSpace: targetSpace.name,
              folder: targetSpace.name,
              driveSection: targetSpace.visibility === 'private' ? 'my-drive' : 'shared-drives',
              updatedAt: 'Just now',
            };
          }
          return {
            ...a,
            spaceId: undefined,
            wikiSpace: undefined,
            folder: 'My Drive',
            driveSection: 'my-drive',
            updatedAt: 'Just now',
          };
        })
      );

      const ownerName = getUserById(asset.ownerId).name;
      const myDriveMessage =
        asset.ownerId === currentUser.id
          ? 'Moved to your My Drive.'
          : `Returned to ${ownerName}'s My Drive.`;

      appendAudit(
        'PERMISSION',
        targetSpace ? 'ASSET_MOVED_TO_SPACE' : 'ASSET_REMOVED_FROM_SPACE',
        asset.title,
        targetSpace
          ? `Moved "${asset.title}" to Space "${targetSpace.name}".`
          : `Removed "${asset.title}" from Space (${myDriveMessage}).`,
        'ALLOWED'
      );

      if (targetSpace) {
        showToast(`Moved "${asset.title}" to ${targetSpace.name}`, undefined, 'success');
      } else {
        showToast('Removed from Space', `"${asset.title}" · ${myDriveMessage}`, 'info');
      }
    },
    [assets, spaces, currentUser, teams, getUserById, appendAudit, showToast]
  );

  const createTeam = useCallback(
    (input: CreateTeamInput): { team: Team; space?: WorkspaceSpace } => {
      const id = createUniqueId('team');
      const name = input.name.trim() || 'New Team';
      const cleanHandle = normalizeTeamHandle(input.handle, name);
      const leadId = input.leadId || currentUserId;
      const memberIds = Array.from(
        new Set([leadId, ...(input.memberIds ?? [])])
      );

      let createdSpace: WorkspaceSpace | undefined;
      if (input.autoCreateSpace) {
        const spaceId = createUniqueId('space');
        createdSpace = {
          id: spaceId,
          name,
          description:
            input.description.trim() ||
            `Dedicated workspace space for ${name} (@${cleanHandle}).`,
          visibility: 'team',
          defaultAccess: 'edit',
          teamId: id,
          managerIds: [leadId],
          icon: 'users',
        };
        setSpaces((prev) => [...prev, createdSpace!]);
      }

      const team: Team = {
        id,
        name,
        handle: cleanHandle,
        description:
          input.description.trim() ||
          `People & permissions group for ${name}.`,
        leadId,
        memberIds,
        defaultSpaceId: createdSpace?.id,
      };
      setTeams((prev) => [...prev, team]);

      appendAudit(
        'PERMISSION',
        createdSpace ? 'TEAM_AND_SPACE_CREATED' : 'TEAM_CREATED',
        `${team.name} (@${team.handle})`,
        createdSpace
          ? `Created team and auto-provisioned linked Space "${createdSpace.name}".`
          : `Created team led by ${getUserById(leadId).name}.`,
        'ALLOWED'
      );

      if (createdSpace) {
        showToast(
          'Team & linked Space created',
          `"${team.name}" (@${team.handle}) + "${createdSpace.name}" Space ready in Workspace.`,
          'success'
        );
      } else {
        showToast(
          'Team created',
          `"${team.name}" (@${team.handle}) added to Organization.`,
          'success'
        );
      }

      return { team, space: createdSpace };
    },
    [currentUserId, normalizeTeamHandle, appendAudit, getUserById, showToast]
  );

  const updateTeam = useCallback(
    (teamId: string, patch: UpdateTeamInput) => {
      const existing = teams.find((t) => t.id === teamId);
      if (!existing) return;

      const nextName = patch.name !== undefined ? patch.name.trim() || existing.name : existing.name;
      const nextHandle =
        patch.handle !== undefined
          ? normalizeTeamHandle(patch.handle, nextName)
          : existing.handle;
      const nextDescription =
        patch.description !== undefined ? patch.description.trim() : existing.description;
      const nextLeadId = patch.leadId || existing.leadId;
      const baseMembers = patch.memberIds ?? existing.memberIds;
      const nextMemberIds = Array.from(new Set([nextLeadId, ...baseMembers]));
      const nextDefaultSpaceId =
        'defaultSpaceId' in patch
          ? patch.defaultSpaceId || undefined
          : existing.defaultSpaceId;

      setTeams((prev) =>
        prev.map((t) =>
          t.id === teamId
            ? {
                ...t,
                name: nextName,
                handle: nextHandle,
                description: nextDescription,
                leadId: nextLeadId,
                memberIds: nextMemberIds,
                defaultSpaceId: nextDefaultSpaceId,
              }
            : t
        )
      );

      appendAudit(
        'PERMISSION',
        'TEAM_UPDATED',
        `${nextName} (@${nextHandle})`,
        `Updated team (${nextMemberIds.length} members · Lead: ${getUserById(nextLeadId).name}).`,
        'ALLOWED'
      );
      showToast('Team updated', `"${nextName}" (@${nextHandle}) changes saved.`, 'success');
    },
    [teams, normalizeTeamHandle, appendAudit, getUserById, showToast]
  );

  const deleteTeam = useCallback(
    (teamId: string) => {
      const existing = teams.find((t) => t.id === teamId);
      if (!existing) return;

      setProjects((prev) =>
        prev.map((p) => (p.ownerTeamId === teamId ? { ...p, ownerTeamId: undefined } : p))
      );

      setSpaces((prev) =>
        prev.map((s) =>
          s.teamId === teamId
            ? { ...s, visibility: 'company', teamId: undefined }
            : s
        )
      );

      setTeams((prev) => prev.filter((t) => t.id !== teamId));

      appendAudit(
        'PERMISSION',
        'TEAM_DELETED',
        `${existing.name} (@${existing.handle})`,
        'Deleted team; linked Projects unassigned and Team Spaces converted to Company visibility.',
        'RECORDED'
      );
      showToast(
        'Team deleted',
        `"${existing.name}" removed. Projects and Spaces remain intact.`,
        'info'
      );
    },
    [teams, appendAudit, showToast]
  );

  const openWorkspaceAsset = useCallback(
    (assetId: string) => {
      const asset = assets.find((a) => a.id === assetId);
      if (!asset || !canViewAsset(currentUser, asset, spaces, teams)) {
        showToast(
          'Access restricted',
          'You do not have permission to open this file or Space.',
          'info'
        );
        return;
      }
      setAppMode('prototype');
      setActiveModuleState('workspace');
      setActiveAssetId(assetId);
    },
    [assets, currentUser, spaces, teams, showToast]
  );

  const openBaseTemplateModal = useCallback(() => {
    setBaseTemplateModalOpen(true);
  }, []);

  const createBaseFromTemplate = useCallback(
    (template: BaseTemplateId, customTitle?: string, options?: { spaceId?: string }) => {
      const templateDef = baseTemplates.find((t) => t.id === template);

      const scopedProject = activeProjectScope
        ? projects.find((p) => p.id === activeProjectScope)
        : undefined;

      let targetSpaceId = options?.spaceId ?? selectedSpaceId ?? undefined;
      if (!targetSpaceId && scopedProject?.defaultSpaceId) {
        const candidateSpace = spaces.find((s) => s.id === scopedProject.defaultSpaceId);
        if (candidateSpace && canEditInSpace(currentUser, candidateSpace, teams)) {
          targetSpaceId = candidateSpace.id;
        }
      }

      const targetSpace = targetSpaceId ? spaces.find((s) => s.id === targetSpaceId) : undefined;
      if (targetSpace && !canEditInSpace(currentUser, targetSpace, teams)) {
        showToast(
          'Read-only Space',
          `You have view-only access in "${targetSpace.name}". Ask a Space Manager to create files here.`,
          'info'
        );
        return;
      }

      const meta = templateDef
        ? { title: templateDef.title, desc: templateDef.description }
        : {
            title: 'Untitled Base',
            desc: 'Custom relational table with Grid, Kanban, Dashboard, and Automation views.',
          };
      const id = createUniqueId('asset-base');
      const created: WorkspaceAsset = {
        id,
        title: customTitle?.trim() || meta.title,
        type: 'base',
        folder: targetSpace ? targetSpace.name : 'My Drive',
        driveSection: targetSpace
          ? targetSpace.visibility === 'private'
            ? 'my-drive'
            : 'shared-drives'
          : 'my-drive',
        spaceId: targetSpace?.id,
        wikiSpace: targetSpace?.name,
        ownerId: currentUserId,
        updatedAt: 'Just now',
        starred: false,
        linkAccess: targetSpace?.visibility === 'private' ? 'private' : 'org',
        disableDownload: false,
        guests: [],
        description: meta.desc,
        ...(template === 'project' ? { templateKind: 'roadmap' as const } : {}),
        projectIds: scopedProject ? [scopedProject.id] : undefined,
      };
      const validUserIds = new Set(users.map((u) => u.id));
      const seededRows = buildTemplateRecords(templateDef, id, currentUserId, validUserIds);
      setAssets((prev) => [created, ...prev]);
      setBaseRecords((prev) => [...seededRows, ...prev]);
      setBaseTemplateModalOpen(false);
      setAppMode('prototype');
      setActiveModuleState('workspace');
      setActiveAssetId(id);
      const locationLabel = targetSpace ? targetSpace.name : 'My Drive';
      showToast(
        scopedProject
          ? `Created in ${locationLabel} · Linked to ${scopedProject.name}`
          : 'Created new Base',
        scopedProject
          ? `"${created.title}" opened in Workspace.`
          : targetSpace
            ? `"${created.title}" created inside ${targetSpace.name}.`
            : `"${created.title}" opened in Workspace.`,
        'success'
      );
    },
    [
      baseTemplates,
      selectedSpaceId,
      activeProjectScope,
      projects,
      spaces,
      currentUser,
      currentUserId,
      users,
      teams,
      showToast,
    ]
  );

  const createWorkspaceAsset = useCallback(
    (
      type: WorkspaceAssetType,
      customTitle?: string,
      options?: { backingBaseId?: string; skipToast?: boolean; spaceId?: string }
    ) => {
      if (type === 'base') {
        createBaseFromTemplate('blank', customTitle, { spaceId: options?.spaceId });
        return;
      }

      const scopedProject = activeProjectScope
        ? projects.find((p) => p.id === activeProjectScope)
        : undefined;

      let targetSpaceId = options?.spaceId ?? selectedSpaceId ?? undefined;
      if (!targetSpaceId && scopedProject?.defaultSpaceId) {
        const candidateSpace = spaces.find((s) => s.id === scopedProject.defaultSpaceId);
        if (candidateSpace && canEditInSpace(currentUser, candidateSpace, teams)) {
          targetSpaceId = candidateSpace.id;
        }
      }

      const targetSpace = targetSpaceId ? spaces.find((s) => s.id === targetSpaceId) : undefined;
      if (targetSpace && !canEditInSpace(currentUser, targetSpace, teams)) {
        showToast(
          'Read-only Space',
          `You have view-only access in "${targetSpace.name}". Ask a Space Manager to create files here.`,
          'info'
        );
        return;
      }

      const defaults: Record<Exclude<WorkspaceAssetType, 'base'>, { title: string; desc: string }> = {
        doc: { title: 'Untitled Document', desc: 'Collaborative document with inline comments and live embeds.' },
        sheet: { title: 'Untitled Spreadsheet', desc: 'Spreadsheet workbook with formulas and .xlsx export.' },
        slide: { title: 'Untitled Presentation', desc: 'Slide deck with live KPI widgets and presenter mode.' },
        form: { title: 'Untitled Form', desc: 'Shareable form writing responses directly into Base.' },
      };
      const meta = defaults[type];
      const defaultFeedbackBase =
        assets.find(
          (a) =>
            a.type === 'base' &&
            a.templateKind === 'feedback' &&
            canViewAsset(currentUser, a, spaces, teams)
        ) ??
        assets.find((a) => a.type === 'base' && canViewAsset(currentUser, a, spaces, teams)) ??
        assets.find((a) => a.type === 'base');
      const id = createUniqueId(`asset-${type}`);
      const created: WorkspaceAsset = {
        id,
        title: customTitle ?? meta.title,
        type,
        folder: targetSpace ? targetSpace.name : 'My Drive',
        driveSection: targetSpace
          ? targetSpace.visibility === 'private'
            ? 'my-drive'
            : 'shared-drives'
          : 'my-drive',
        spaceId: targetSpace?.id,
        wikiSpace: targetSpace?.name,
        ownerId: currentUserId,
        updatedAt: 'Just now',
        starred: false,
        linkAccess: targetSpace?.visibility === 'private' ? 'private' : 'org',
        disableDownload: false,
        guests: [],
        description: meta.desc,
        backingBaseId:
          type === 'form' ? (options?.backingBaseId ?? defaultFeedbackBase?.id) : undefined,
        projectIds: scopedProject ? [scopedProject.id] : undefined,
      };
      setAssets((prev) => [created, ...prev]);
      setAppMode('prototype');
      setActiveModuleState('workspace');
      setActiveAssetId(id);
      if (!options?.skipToast) {
        const locationLabel = targetSpace ? targetSpace.name : 'My Drive';
        showToast(
          scopedProject
            ? `Created in ${locationLabel} · Linked to ${scopedProject.name}`
            : `Created new ${type.toUpperCase()}`,
          scopedProject
            ? `"${created.title}" opened in Workspace.`
            : targetSpace
              ? `"${created.title}" created inside ${targetSpace.name}.`
              : `"${created.title}" opened in Workspace.`,
          'success'
        );
      }
    },
    [
      createBaseFromTemplate,
      selectedSpaceId,
      activeProjectScope,
      projects,
      spaces,
      assets,
      currentUser,
      currentUserId,
      teams,
      showToast,
    ]
  );

  const toggleStarAsset = useCallback((assetId: string) => {
    setAssets((prev) => prev.map((a) => (a.id === assetId ? { ...a, starred: !a.starred } : a)));
  }, []);

  const setAssetProjects = useCallback(
    (assetId: string, projectIds: string[]) => {
      const target = assets.find((a) => a.id === assetId);
      if (!target || !canMoveAsset(currentUser, target, spaces, teams)) {
        showToast('Access denied', 'You do not have permission to link this file to projects.', 'info');
        return;
      }
      const validIds = Array.from(
        new Set(
          projectIds.filter((pid) =>
            projects.some(
              (p) => p.id === pid && p.status !== 'archived' && canViewProject(currentUser, p, teams)
            )
          )
        )
      );
      setAssets((prev) =>
        prev.map((a) =>
          a.id === assetId
            ? { ...a, projectIds: validIds.length > 0 ? validIds : [], updatedAt: 'Just now' }
            : a
        )
      );
      const names = validIds
        .map((pid) => projects.find((p) => p.id === pid)?.name)
        .filter(Boolean);
      showToast(
        names.length > 0 ? 'Updated project links' : 'Removed project links',
        names.length > 0
          ? `"${target.title}" linked to ${names.join(', ')}.`
          : `"${target.title}" is no longer linked to any project.`,
        'success'
      );
    },
    [assets, projects, currentUser, spaces, teams, showToast]
  );

  const toggleAssetProject = useCallback(
    (assetId: string, projectId: string) => {
      const target = assets.find((a) => a.id === assetId);
      const proj = projects.find((p) => p.id === projectId);
      if (!target || !proj) return;
      if (
        !canMoveAsset(currentUser, target, spaces, teams) ||
        !canViewProject(currentUser, proj, teams)
      ) {
        showToast('Access denied', 'You do not have permission to update project links for this file.', 'info');
        return;
      }
      const existing = target.projectIds ?? [];
      const hasLink = existing.includes(projectId);
      const next = hasLink ? existing.filter((id) => id !== projectId) : [...existing, projectId];
      setAssets((prev) =>
        prev.map((a) =>
          a.id === assetId ? { ...a, projectIds: next, updatedAt: 'Just now' } : a
        )
      );
      showToast(
        hasLink ? `Unlinked from ${proj.name}` : `Linked to ${proj.name}`,
        `"${target.title}" updated.`,
        hasLink ? 'info' : 'success'
      );
    },
    [assets, projects, currentUser, spaces, teams, showToast]
  );

  const updateAssetSharing = useCallback(
    (assetId: string, patch: Partial<Pick<WorkspaceAsset, 'linkAccess' | 'disableDownload' | 'linkExpiryDays'>>) => {
      const target = assets.find((a) => a.id === assetId);
      if (!target || !canShareAsset(currentUser, target, spaces, teams)) {
        appendAudit(
          'PERMISSION',
          'SHARING_POLICY_DENIED',
          target?.title ?? assetId,
          `User ${currentUser.name} attempted to modify sharing policy without permission.`,
          'BLOCKED'
        );
        showToast('Access denied', 'You do not have permission to change sharing settings for this file.', 'info');
        return;
      }
      setAssets((prev) => prev.map((a) => (a.id === assetId ? { ...a, ...patch } : a)));
      appendAudit(
        'PERMISSION',
        'SHARING_POLICY_UPDATED',
        target.title,
        `Updated sharing settings (${Object.keys(patch).join(', ')}).`,
        'ALLOWED'
      );
    },
    [assets, currentUser, spaces, teams, appendAudit, showToast]
  );

  const addGuestToAsset = useCallback(
    (assetId: string, guest: SharedGuest) => {
      const target = assets.find((a) => a.id === assetId);
      const normalizedEmail = guest.email.trim().toLowerCase();
      if (!normalizedEmail) return;
      const normalizedGuest: SharedGuest = { ...guest, email: normalizedEmail };
      if (!target || !canShareAsset(currentUser, target, spaces, teams)) {
        appendAudit(
          'PERMISSION',
          'GUEST_ACCESS_DENIED',
          target?.title ?? assetId,
          `User ${currentUser.name} attempted to invite ${normalizedEmail} without share permission.`,
          'BLOCKED'
        );
        showToast('Access denied', 'You do not have permission to invite collaborators to this file.', 'info');
        return;
      }
      setAssets((prev) =>
        prev.map((a) =>
          a.id === assetId
            ? {
                ...a,
                guests: [
                  ...a.guests.filter((g) => g.email.trim().toLowerCase() !== normalizedEmail),
                  normalizedGuest,
                ],
              }
            : a
        )
      );
      appendAudit(
        'PERMISSION',
        'GUEST_ACCESS_INVITED',
        target.title,
        `Granted ${normalizedGuest.role} access to ${normalizedEmail}.`,
        'ALLOWED'
      );
      showToast('Guest invited', `${normalizedEmail} granted ${normalizedGuest.role} access.`, 'success');
    },
    [assets, currentUser, spaces, teams, appendAudit, showToast]
  );

  const assertCanEditBaseAsset = useCallback(
    (baseAssetId: string | undefined, actionLabel: string): boolean => {
      if (!baseAssetId) return false;
      const targetAsset = assets.find((a) => a.id === baseAssetId);
      if (!targetAsset || !canEditAsset(currentUser, targetAsset, spaces, teams)) {
        appendAudit(
          'PERMISSION',
          'BASE_EDIT_DENIED',
          targetAsset?.title ?? baseAssetId,
          `${currentUser.name} attempted to ${actionLabel} without edit permission.`,
          'BLOCKED'
        );
        showToast(
          'Read-only access',
          'You only have view or comment permissions on this Base.',
          'info'
        );
        return false;
      }
      return true;
    },
    [assets, currentUser, spaces, teams, appendAudit, showToast]
  );

  const executeAutomationRule = useCallback(
    (rule: BaseAutomationRule, triggerRecord?: BaseRecord) => {
      const baseAsset = assets.find((a) => a.id === rule.baseAssetId);
      setBaseAutomations((prev) =>
        prev.map((r) =>
          r.id === rule.id
            ? { ...r, executions: r.executions + 1, lastTriggered: 'Just now' }
            : r
        )
      );

      if (rule.actionKind === 'chat_channel') {
        const destChannel =
          (rule.targetChannelId
            ? channels.find((c) => c.id === rule.targetChannelId && canViewChannel(currentUser, c))
            : undefined) ??
          channels.find((c) => c.kind === 'channel' && canViewChannel(currentUser, c)) ??
          channels.find((c) => canViewChannel(currentUser, c));
        if (destChannel) {
          const recordDetail = triggerRecord
            ? `**${triggerRecord.title}** (${triggerRecord.stage} · ${triggerRecord.priority})`
            : baseAsset?.title ?? 'Base record';
          sendMessage(
            destChannel.id,
            `⚡ **Base Automation · ${rule.name}:** ${recordDetail} — ${rule.actionDescription}`
          );
        }
      } else if (rule.actionKind === 'create_task') {
        addTask({
          title: triggerRecord
            ? `[${rule.name}] Follow up: ${triggerRecord.title}`
            : `Automation follow-up: ${rule.name}`,
          priority: triggerRecord?.priority === 'P0' ? 'high' : 'medium',
          dueDate: triggerRecord?.targetDate || WORKSPACE_TODAY_ISO,
          assigneeId: triggerRecord?.ownerId ?? currentUserId,
          projectId: baseAsset?.projectIds?.[0],
          sourceType: 'personal',
          sourceLabel: baseAsset?.title ?? 'Base Automation',
          sourceModule: 'workspace',
          sourceEntityId: rule.baseAssetId,
        });
      } else if (rule.actionKind === 'notify_owner') {
        const recipientId = triggerRecord?.ownerId ?? baseAsset?.ownerId ?? currentUserId;
        setNotifications((prev) => [
          {
            id: createUniqueId('notif-auto'),
            kind: 'task',
            title: `${rule.name}: ${triggerRecord?.title ?? baseAsset?.title ?? 'Base record updated'}`,
            preview: rule.actionDescription,
            actorId: currentUserId,
            recipientId,
            timestamp: 'Just now',
            unread: true,
            targetModule: 'workspace',
            targetEntityId: rule.baseAssetId,
          },
          ...prev,
        ]);
      }

      appendAudit(
        'WORKSPACE',
        'BASE_AUTOMATION_EXECUTED',
        `${baseAsset?.title ?? rule.baseAssetId} · ${rule.name}`,
        triggerRecord
          ? `Triggered on "${triggerRecord.title}" (${rule.triggerField}: ${rule.triggerValue}) → ${rule.actionKind}.`
          : `Executed rule (${rule.actionKind}).`,
        'ALLOWED'
      );
    },
    [assets, channels, currentUser, currentUserId, sendMessage, addTask, appendAudit]
  );

  const addBaseAutomation = useCallback(
    (
      input: Omit<BaseAutomationRule, 'id' | 'executions' | 'lastTriggered'>
    ): BaseAutomationRule | null => {
      if (!assertCanEditBaseAsset(input.baseAssetId, 'create a Base automation')) return null;
      const created: BaseAutomationRule = {
        ...input,
        id: createUniqueId('auto'),
        executions: 0,
        lastTriggered: 'Never',
      };
      setBaseAutomations((prev) => [created, ...prev]);
      const baseAsset = assets.find((a) => a.id === input.baseAssetId);
      appendAudit(
        'WORKSPACE',
        'BASE_AUTOMATION_CREATED',
        `${baseAsset?.title ?? input.baseAssetId} · ${created.name}`,
        `Added rule (${created.triggerField} = ${created.triggerValue} → ${created.actionKind}).`,
        'ALLOWED'
      );
      showToast('Automation created', `"${created.name}" is now active in Base.`, 'success');
      return created;
    },
    [assets, assertCanEditBaseAsset, appendAudit, showToast]
  );

  const toggleBaseAutomation = useCallback(
    (ruleId: string, enabled?: boolean) => {
      const rule = baseAutomations.find((r) => r.id === ruleId);
      if (!rule || !assertCanEditBaseAsset(rule.baseAssetId, 'toggle a Base automation')) return;
      const nextEnabled = enabled ?? !rule.enabled;
      setBaseAutomations((prev) =>
        prev.map((r) => (r.id === ruleId ? { ...r, enabled: nextEnabled } : r))
      );
      showToast(
        nextEnabled ? 'Automation enabled' : 'Automation paused',
        `"${rule.name}" ${nextEnabled ? 'will run on matching Base changes.' : 'is paused.'}`,
        'info'
      );
    },
    [baseAutomations, assertCanEditBaseAsset, showToast]
  );

  const runBaseAutomation = useCallback(
    (ruleId: string, triggerRecord?: BaseRecord) => {
      const rule = baseAutomations.find((r) => r.id === ruleId);
      if (!rule || !assertCanEditBaseAsset(rule.baseAssetId, 'run a Base automation')) return;
      const sampleRecord =
        triggerRecord ?? baseRecords.find((r) => r.tableId === rule.baseAssetId);
      executeAutomationRule(rule, sampleRecord);
      showToast(
        'Automation executed',
        `"${rule.name}" ran${sampleRecord ? ` on "${sampleRecord.title}"` : ''}.`,
        'success'
      );
    },
    [baseAutomations, baseRecords, assertCanEditBaseAsset, executeAutomationRule, showToast]
  );

  const updateBaseRecordStage = useCallback(
    (recordId: string, stage: BaseStage) => {
      const rec = baseRecords.find((r) => r.id === recordId);
      if (!rec || !assertCanEditBaseAsset(rec.tableId, 'update record stage')) return;
      if (rec.stage === stage) return;
      setBaseRecords((prev) => prev.map((r) => (r.id === recordId ? { ...r, stage } : r)));
      const updatedRec: BaseRecord = { ...rec, stage };
      const matchingRules = baseAutomations.filter(
        (rule) =>
          rule.enabled &&
          rule.baseAssetId === rec.tableId &&
          rule.triggerField === 'stage' &&
          rule.triggerValue === stage
      );
      matchingRules.forEach((rule) => executeAutomationRule(rule, updatedRec));
      if (matchingRules.length > 0) {
        showToast(
          'Automation triggered',
          `${matchingRules.length} rule${matchingRules.length === 1 ? '' : 's'} ran for "${rec.title}" (${stage}).`,
          'ai'
        );
      }
    },
    [baseRecords, baseAutomations, assertCanEditBaseAsset, executeAutomationRule, showToast]
  );

  const runAiFillOnBase = useCallback(
    (tableId: string) => {
      if (!assertCanEditBaseAsset(tableId, 'run AI field fill')) return;
      const targetAsset = assets.find((a) => a.id === tableId);
      setBaseRecords((prev) =>
        prev.map((r) => {
          if (r.tableId !== tableId || r.aiFilled) return r;
          const summary =
            typeof r.score === 'number'
              ? r.score >= 4
                ? `Positive signal (${r.score}/5) · High satisfaction in ${r.department}; share insights with product team.`
                : `Actionable feedback (${r.score}/5, ${r.priority}) · Prioritize for ${r.department} triage.`
              : r.stage === 'Review'
                ? `Ready for ${r.department} sign-off (${r.priority}); confirm launch checklist.`
                : r.stage === 'In Progress'
                  ? `Active ${r.priority} workstream in ${r.department}${r.budget > 0 ? ` ($${r.budget.toLocaleString()} allocated)` : ''}.`
                  : `Copilot triaged (${r.priority}) · Scoped for ${r.department} ${r.stage.toLowerCase()} queue.`;
          return {
            ...r,
            aiFilled: true,
            aiFieldSummary: summary,
          };
        })
      );
      appendAudit(
        'AI_RAG',
        'COPILOT_AI_FIELD_RUN',
        targetAsset?.title ?? tableId,
        'Populated empty AI Field rows within workspace permission boundaries.',
        'ALLOWED'
      );
      showToast('Copilot AI Field complete', 'Populated missing insights across all visible rows.', 'ai');
    },
    [assets, appendAudit, showToast, assertCanEditBaseAsset]
  );

  const addBaseRecord = useCallback(
    (
      tableId: string,
      title: string,
      department: string,
      options?: {
        accountId?: string;
        priority?: BaseRecord['priority'];
        stage?: BaseStage;
        budget?: number;
        notes?: string;
        targetDate?: string;
        ownerId?: string;
        position?: 'start' | 'end';
      }
    ) => {
      if (!assertCanEditBaseAsset(tableId, 'add a Base record')) return '';
      const id = createUniqueId('rec');
      const targetAsset = assets.find((a) => a.id === tableId);
      const supportsScore =
        targetAsset?.templateKind === 'feedback' ||
        baseRecords.some((r) => r.tableId === tableId && typeof r.score === 'number');
      const rec: BaseRecord = {
        id,
        tableId,
        title,
        accountId: options?.accountId,
        ownerId: options?.ownerId ?? currentUserId,
        department,
        stage: options?.stage ?? 'Backlog',
        priority: options?.priority ?? 'P1',
        budget: options?.budget ?? 0,
        targetDate: options?.targetDate ?? '2026-12-20',
        score: supportsScore ? 5 : undefined,
        notes: options?.notes?.trim() || 'Created interactively in Base.',
        aiFieldSummary: '',
        aiFilled: false,
      };
      setBaseRecords((prev) => (options?.position === 'end' ? [...prev, rec] : [rec, ...prev]));
      const matchingRules = baseAutomations.filter(
        (rule) =>
          rule.enabled &&
          rule.baseAssetId === tableId &&
          rule.triggerField === 'new_record' &&
          (rule.triggerValue === 'Any' ||
            rule.triggerValue === rec.priority ||
            rule.triggerValue === rec.stage)
      );
      matchingRules.forEach((rule) => executeAutomationRule(rule, rec));
      showToast('Record added to Base', `"${title}" saved to table.`, 'success');
      return id;
    },
    [
      assets,
      baseRecords,
      baseAutomations,
      currentUserId,
      showToast,
      assertCanEditBaseAsset,
      executeAutomationRule,
    ]
  );

  const updateBaseRecord = useCallback(
    (recordId: string, patch: Partial<Omit<BaseRecord, 'id'>>) => {
      const rec = baseRecords.find((r) => r.id === recordId);
      if (!rec || !assertCanEditBaseAsset(rec.tableId, 'edit a Base record')) return;
      setBaseRecords((prev) => prev.map((r) => (r.id === recordId ? { ...r, ...patch } : r)));
    },
    [baseRecords, assertCanEditBaseAsset]
  );

  const deleteBaseRecords = useCallback(
    (recordIds: string[]) => {
      if (recordIds.length === 0) return;
      const idSet = new Set(recordIds);
      const tableIds = Array.from(
        new Set(baseRecords.filter((r) => idSet.has(r.id)).map((r) => r.tableId))
      );
      if (tableIds.length === 0 || tableIds.some((tid) => !assertCanEditBaseAsset(tid, 'delete Base records'))) {
        return;
      }
      setBaseRecords((prev) => prev.filter((r) => !idSet.has(r.id)));
      showToast(
        recordIds.length === 1 ? 'Record deleted' : `${recordIds.length} records deleted`,
        'Removed from Base table.',
        'info'
      );
    },
    [baseRecords, assertCanEditBaseAsset, showToast]
  );

  const addBaseCustomField = useCallback(
    (
      baseAssetId: string,
      name: string,
      type: BaseCustomFieldDef['type'],
      options?: string[]
    ) => {
      if (!assertCanEditBaseAsset(baseAssetId, 'add a custom field')) return;
      const trimmed = name.trim();
      if (!trimmed) return;
      const cleanedOptions =
        type === 'select'
          ? options && options.length > 0
            ? options
            : ['Option 1', 'Option 2', 'Option 3']
          : undefined;
      const field: BaseCustomFieldDef = {
        id: createUniqueId('cf'),
        baseAssetId,
        name: trimmed,
        type,
        options: cleanedOptions,
      };
      setBaseCustomFields((prev) => [...prev, field]);
      showToast('Field added', `"${trimmed}" (${type}) added to table.`, 'success');
    },
    [assertCanEditBaseAsset, showToast]
  );

  const updateBaseRecordCustomField = useCallback(
    (recordId: string, fieldId: string, value: string) => {
      const rec = baseRecords.find((r) => r.id === recordId);
      if (!rec || !assertCanEditBaseAsset(rec.tableId, 'update a custom field')) return;
      setBaseRecords((prev) =>
        prev.map((r) =>
          r.id === recordId
            ? { ...r, customFields: { ...(r.customFields ?? {}), [fieldId]: value } }
            : r
        )
      );
    },
    [baseRecords, assertCanEditBaseAsset]
  );

  const addBaseCustomTable = useCallback(
    (baseAssetId: string, name: string): BaseCustomTable | null => {
      if (!assertCanEditBaseAsset(baseAssetId, 'create a custom table')) return null;
      const trimmed = name.trim();
      if (!trimmed) return null;
      const tableId = createUniqueId('btbl');
      const newTable: BaseCustomTable = {
        id: tableId,
        baseAssetId,
        name: trimmed,
        columns: [
          { key: 'title', label: 'Title', type: 'text' },
          {
            key: 'status',
            label: 'Status',
            type: 'select',
            options: ['To Do', 'In Progress', 'Done'],
          },
          { key: 'owner', label: 'Owner', type: 'text' },
          { key: 'notes', label: 'Notes', type: 'text' },
        ],
        rows: [
          {
            id: createUniqueId('ctrow'),
            values: {
              title: `First ${trimmed} item`,
              status: 'To Do',
              owner: currentUser.name,
              notes: 'Click any cell to edit inline',
            },
          },
        ],
      };
      setBaseCustomTables((prev) => [...prev, newTable]);
      setActiveBaseTableId(tableId);
      setActiveBaseViewMode('table');
      showToast('Table created', `"${trimmed}" added to this Base.`, 'success');
      return newTable;
    },
    [assertCanEditBaseAsset, currentUser.name, showToast]
  );

  const addBaseCustomTableRow = useCallback(
    (tableId: string, initialTitle?: string) => {
      const tblTarget = baseCustomTables.find((t) => t.id === tableId);
      if (!tblTarget || !assertCanEditBaseAsset(tblTarget.baseAssetId, 'add a custom table row')) {
        return;
      }
      setBaseCustomTables((prev) =>
        prev.map((tbl) => {
          if (tbl.id !== tableId) return tbl;
          const primaryKey = tbl.columns[0]?.key ?? 'title';
          const values: Record<string, string> = {};
          for (const col of tbl.columns) {
            if (col.key === primaryKey) {
              values[col.key] = initialTitle?.trim() || 'Untitled record';
            } else if (col.type === 'select' && col.options && col.options.length > 0) {
              values[col.key] = col.options[0];
            } else {
              values[col.key] = '';
            }
          }
          return {
            ...tbl,
            rows: [
              ...tbl.rows,
              {
                id: createUniqueId('ctrow'),
                values,
              },
            ],
          };
        })
      );
    },
    [baseCustomTables, assertCanEditBaseAsset]
  );

  const updateBaseCustomTableCell = useCallback(
    (tableId: string, rowId: string, colKey: string, value: string) => {
      const tblTarget = baseCustomTables.find((t) => t.id === tableId);
      if (!tblTarget || !assertCanEditBaseAsset(tblTarget.baseAssetId, 'edit a table cell')) {
        return;
      }
      setBaseCustomTables((prev) =>
        prev.map((tbl) =>
          tbl.id === tableId
            ? {
                ...tbl,
                rows: tbl.rows.map((row) =>
                  row.id === rowId
                    ? { ...row, values: { ...row.values, [colKey]: value } }
                    : row
                ),
              }
            : tbl
        )
      );
    },
    [baseCustomTables, assertCanEditBaseAsset]
  );

  const deleteBaseCustomTableRows = useCallback(
    (tableId: string, rowIds: string[]) => {
      if (rowIds.length === 0) return;
      const tblTarget = baseCustomTables.find((t) => t.id === tableId);
      if (!tblTarget || !assertCanEditBaseAsset(tblTarget.baseAssetId, 'delete table rows')) {
        return;
      }
      const idSet = new Set(rowIds);
      setBaseCustomTables((prev) =>
        prev.map((tbl) =>
          tbl.id === tableId
            ? { ...tbl, rows: tbl.rows.filter((row) => !idSet.has(row.id)) }
            : tbl
        )
      );
    },
    [baseCustomTables, assertCanEditBaseAsset]
  );

  const addBaseCustomTableColumn = useCallback(
    (
      tableId: string,
      label: string,
      type: BaseCustomTableColumn['type'],
      options?: string[]
    ) => {
      const tblTarget = baseCustomTables.find((t) => t.id === tableId);
      if (!tblTarget || !assertCanEditBaseAsset(tblTarget.baseAssetId, 'add a table column')) {
        return;
      }
      const trimmed = label.trim();
      if (!trimmed) return;
      const colKey = createUniqueId('col').replace(/-/g, '_');
      const cleanedOptions =
        type === 'select'
          ? options && options.length > 0
            ? options
            : ['Option 1', 'Option 2', 'Option 3']
          : undefined;
      setBaseCustomTables((prev) =>
        prev.map((tbl) =>
          tbl.id === tableId
            ? {
                ...tbl,
                columns: [
                  ...tbl.columns,
                  { key: colKey, label: trimmed, type, options: cleanedOptions },
                ],
              }
            : tbl
        )
      );
      showToast('Field added', `"${trimmed}" (${type}) added to table.`, 'success');
    },
    [baseCustomTables, assertCanEditBaseAsset, showToast]
  );

  const addBaseAccount = useCallback(
    (input: {
      baseAssetId: string;
      name: string;
      segment?: BaseAccount['segment'];
      arr?: number;
      ownerId?: string;
      health?: BaseAccount['health'];
      region?: string;
    }) => {
      if (!assertCanEditBaseAsset(input.baseAssetId, 'add an account')) return '';
      const id = createUniqueId('acc');
      const account: BaseAccount = {
        id,
        baseAssetId: input.baseAssetId,
        name: input.name.trim() || 'New Account',
        segment: input.segment ?? 'Mid-Market',
        arr: input.arr ?? 48000,
        ownerId: input.ownerId ?? currentUserId,
        health: input.health ?? 'Healthy',
        region: input.region ?? 'North America',
      };
      setBaseAccounts((prev) => [account, ...prev]);
      showToast('Account added', `"${account.name}" linked to Base.`, 'success');
      return id;
    },
    [currentUserId, assertCanEditBaseAsset, showToast]
  );

  const updateBaseAccountHealth = useCallback(
    (accountId: string, health: BaseAccount['health']) => {
      const acc = baseAccounts.find((a) => a.id === accountId);
      if (!acc || !assertCanEditBaseAsset(acc.baseAssetId, 'update account health')) return;
      setBaseAccounts((prev) => prev.map((a) => (a.id === accountId ? { ...a, health } : a)));
    },
    [baseAccounts, assertCanEditBaseAsset]
  );

  const updateBaseAccount = useCallback(
    (accountId: string, patch: Partial<Omit<BaseAccount, 'id'>>) => {
      const acc = baseAccounts.find((a) => a.id === accountId);
      if (!acc || !assertCanEditBaseAsset(acc.baseAssetId, 'edit an account')) return;
      setBaseAccounts((prev) => prev.map((a) => (a.id === accountId ? { ...a, ...patch } : a)));
    },
    [baseAccounts, assertCanEditBaseAsset]
  );

  const addBaseMilestone = useCallback(
    (input: {
      baseAssetId: string;
      recordId: string;
      title: string;
      ownerId?: string;
      dueDate?: string;
      status?: BaseMilestone['status'];
    }) => {
      if (!assertCanEditBaseAsset(input.baseAssetId, 'add a milestone')) return '';
      const id = createUniqueId('ms');
      const milestone: BaseMilestone = {
        id,
        baseAssetId: input.baseAssetId,
        recordId: input.recordId,
        title: input.title.trim() || 'New Milestone',
        ownerId: input.ownerId ?? currentUserId,
        dueDate: input.dueDate ?? '2026-12-15',
        status: input.status ?? 'Planned',
      };
      setBaseMilestones((prev) => [milestone, ...prev]);
      showToast('Milestone added', `"${milestone.title}" linked to initiative.`, 'success');
      return id;
    },
    [currentUserId, assertCanEditBaseAsset, showToast]
  );

  const updateBaseMilestoneStatus = useCallback(
    (milestoneId: string, status: BaseMilestone['status']) => {
      const ms = baseMilestones.find((m) => m.id === milestoneId);
      if (!ms || !assertCanEditBaseAsset(ms.baseAssetId, 'update milestone status')) return;
      setBaseMilestones((prev) => prev.map((m) => (m.id === milestoneId ? { ...m, status } : m)));
    },
    [baseMilestones, assertCanEditBaseAsset]
  );

  const updateBaseMilestone = useCallback(
    (milestoneId: string, patch: Partial<Omit<BaseMilestone, 'id'>>) => {
      const ms = baseMilestones.find((m) => m.id === milestoneId);
      if (!ms || !assertCanEditBaseAsset(ms.baseAssetId, 'edit a milestone')) return;
      setBaseMilestones((prev) => prev.map((m) => (m.id === milestoneId ? { ...m, ...patch } : m)));
    },
    [baseMilestones, assertCanEditBaseAsset]
  );

  const createBaseAppFromPrompt = useCallback(
    (baseAssetId: string, prompt: string): BaseCustomApp | null => {
      if (!assertCanEditBaseAsset(baseAssetId, 'create a Base app')) return null;
      const trimmed = prompt.trim() || 'Custom Workspace App';
      const lower = trimmed.toLowerCase();
      let layout: BaseAppLayout = 'portal';
      if (lower.includes('pipeline') || lower.includes('kanban') || lower.includes('deal') || lower.includes('crm')) {
        layout = 'pipeline';
      } else if (lower.includes('kpi') || lower.includes('metric') || lower.includes('tracker') || lower.includes('analytics')) {
        layout = 'kpi_tracker';
      } else if (lower.includes('intake') || lower.includes('feedback') || lower.includes('form') || lower.includes('triage')) {
        layout = 'intake_hub';
      }

      const sourceTables: BaseCustomApp['sourceTables'] = ['initiatives'];
      if (lower.includes('account') || lower.includes('client') || lower.includes('customer') || layout === 'portal') {
        sourceTables.push('accounts');
      }
      if (lower.includes('milestone') || lower.includes('timeline') || lower.includes('delivery') || layout === 'portal') {
        sourceTables.push('milestones');
      }

      const targetAsset = assets.find((a) => a.id === baseAssetId);
      const baseTitle = targetAsset?.title ?? 'Base';
      const layoutLabel =
        layout === 'portal'
          ? 'Client Portal'
          : layout === 'pipeline'
            ? 'Delivery Pipeline'
            : layout === 'kpi_tracker'
              ? 'KPI Tracker'
              : 'Intake Hub';

      const appName =
        trimmed.length <= 42
          ? trimmed.replace(/^(build|create|make)\s+(a|an)\s+/i, '').replace(/\.$/, '')
          : `${baseTitle} · ${layoutLabel}`;
      const normalizedName = appName.charAt(0).toUpperCase() + appName.slice(1);
      const slugSuffix = String((uniqueIdCounter = (uniqueIdCounter + 1) % 10_000)).padStart(4, '0');
      const slug = `${normalizedName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 28)}-${slugSuffix}`;

      const created: BaseCustomApp = {
        id: createUniqueId('app'),
        baseAssetId,
        name: normalizedName,
        description: `Generated from prompt: "${trimmed}"`,
        layout,
        sourceTables: Array.from(new Set(sourceTables)),
        published: false,
        shareSlug: slug,
        promptHistory: [trimmed],
        widgets: {
          showKpis: true,
          showQuickCreate: layout !== 'kpi_tracker',
          showStageFilter: true,
          showSearch: true,
          allowInlineStageUpdate: true,
          showAccountColumn: sourceTables.includes('accounts'),
        },
        updatedAt: 'Just now',
      };

      setBaseApps((prev) => [created, ...prev]);
      showToast('App generated in Studio', `"${created.name}" is ready to preview & publish.`, 'ai');
      return created;
    },
    [assets, assertCanEditBaseAsset, showToast]
  );

  const updateBaseApp = useCallback(
    (appId: string, patch: Partial<Omit<BaseCustomApp, 'id'>>) => {
      const app = baseApps.find((a) => a.id === appId);
      if (!app || !assertCanEditBaseAsset(app.baseAssetId, 'update a Base app')) return;
      setBaseApps((prev) =>
        prev.map((a) => (a.id === appId ? { ...a, ...patch, updatedAt: 'Just now' } : a))
      );
    },
    [baseApps, assertCanEditBaseAsset]
  );

  const toggleBaseAppPublish = useCallback(
    (appId: string) => {
      const target = baseApps.find((a) => a.id === appId);
      if (!target || !assertCanEditBaseAsset(target.baseAssetId, 'publish a Base app')) return;
      const nextPublished = !target.published;
      setBaseApps((prev) =>
        prev.map((a) => (a.id === appId ? { ...a, published: nextPublished, updatedAt: 'Just now' } : a))
      );
      showToast(
        nextPublished ? 'App published' : 'App unpublished',
        nextPublished
          ? `Live at /apps/${target.shareSlug}`
          : `"${target.name}" reverted to draft.`,
        nextPublished ? 'success' : 'info'
      );
    },
    [baseApps, assertCanEditBaseAsset, showToast]
  );

  const toggleTask = useCallback(
    (taskId: string) => {
      const target = tasks.find((t) => t.id === taskId);
      if (!target) return;
      if (!canMutateTask(target)) {
        appendAudit(
          'PERMISSION',
          'TASK_TOGGLE_DENIED',
          target.key ?? target.title,
          `${currentUser.name} attempted to toggle completion on "${target.title}" without permission.`,
          'BLOCKED'
        );
        showToast('Access restricted', 'You do not have permission to update this task.', 'info');
        return;
      }
      setTasks((prev) =>
        prev.map((t) => {
          if (t.id !== taskId) return t;
          const nextCompleted = !t.completed;
          const nextStatus: TaskStatus = nextCompleted ? 'done' : 'todo';
          const nextActivity =
            nextCompleted && t.status !== 'done' && t.reporterId
              ? [
                  ...(t.activityLog ?? []),
                  {
                    id: createUniqueId('act'),
                    actorId: currentUserId,
                    text: `Marked Done by ${currentUser.name}`,
                    timestamp: 'Just now',
                  },
                ]
              : t.activityLog;
          return {
            ...t,
            completed: nextCompleted,
            status: nextStatus,
            bucket: getTaskDateBucket(t.dueDate, nextCompleted, nextStatus),
            activityLog: nextActivity,
          };
        })
      );
    },
    [tasks, canMutateTask, currentUser.name, currentUserId, appendAudit, showToast]
  );

  const decideApproval = useCallback(
    (approvalId: string, decision: 'approved' | 'rejected', note?: string) => {
      const req = approvals.find((a) => a.id === approvalId);
      if (!req) return;
      if (!canViewApproval(currentUser, req) || !canDecideApproval(currentUser, req)) {
        appendAudit(
          'PERMISSION',
          'APPROVAL_DECISION_DENIED',
          `${req.code} · ${req.title}`,
          `${currentUser.name} attempted to ${decision} an approval without authorization.`,
          'BLOCKED'
        );
        showToast(
          'Approval restricted',
          'Only the current assigned approver can approve or reject this pending request.',
          'info'
        );
        return;
      }

      const currentIdx = req.chain.findIndex((s) => s.state === 'current');
      const nextWaitingIdx =
        decision === 'approved'
          ? req.chain.findIndex((s, idx) => s.state === 'waiting' && idx > currentIdx)
          : -1;
      const nextStep = nextWaitingIdx !== -1 ? req.chain[nextWaitingIdx] : null;
      const nextApprover = nextStep ? getUserById(nextStep.approverId) : null;
      const overallStatus: ApprovalRequest['status'] =
        decision === 'rejected'
          ? 'rejected'
          : nextApprover
            ? 'pending'
            : 'approved';

      setApprovals((prev) =>
        prev.map((a) => {
          if (a.id !== approvalId) return a;
          const aCurrentIdx = a.chain.findIndex((s) => s.state === 'current');
          const aNextWaitingIdx =
            decision === 'approved'
              ? a.chain.findIndex((s, idx) => s.state === 'waiting' && idx > aCurrentIdx)
              : -1;
          const nextChain = a.chain.map((step, idx) => {
            if (step.state === 'current') {
              return { ...step, state: decision, timestamp: nowTimeStr() } as const;
            }
            if (decision === 'approved' && idx === aNextWaitingIdx) {
              return { ...step, state: 'current' } as const;
            }
            return step;
          });
          const nextStatus: ApprovalRequest['status'] =
            decision === 'rejected'
              ? 'rejected'
              : aNextWaitingIdx !== -1
                ? 'pending'
                : 'approved';
          return {
            ...a,
            status: nextStatus,
            decisionNote:
              note ??
              (decision === 'rejected'
                ? 'Rejected with feedback — requester notified in Chat.'
                : aNextWaitingIdx !== -1 && nextApprover
                  ? `Step approved by ${currentUser.name} · Routed to ${nextApprover.name}.`
                  : `Approved by ${currentUser.name} — synced to Chat & Base archive.`),
            chain: nextChain,
          };
        })
      );

      if (decision === 'approved' && nextApprover) {
        setNotifications((prev) => [
          {
            id: createUniqueId('notif-apr'),
            kind: 'task',
            title: `${req.code} · Approval routed to you: ${req.title}`,
            preview: `${currentUser.name} approved their step. Awaiting your sign-off.`,
            actorId: currentUser.id,
            recipientId: nextApprover.id,
            timestamp: 'Just now',
            unread: true,
            targetModule: 'approvals',
            targetEntityId: req.id,
          },
          ...prev,
        ]);
        appendAudit(
          'APPROVAL',
          'APPROVAL_STEP_APPROVED',
          `${req.code} · ${req.title}`,
          `Step approved by ${currentUser.name}; routed to ${nextApprover.name}.`,
          'RECORDED'
        );
        showToast(
          `Step approved · Routed to ${nextApprover.name}`,
          `${req.code} is now awaiting ${nextApprover.name}'s sign-off.`,
          'success'
        );
        return;
      }

      const isApproved = overallStatus === 'approved';
      const decisionDetail =
        note?.trim() ||
        (isApproved
          ? `Approved by ${currentUser.name} — synced to Chat & Base archive.`
          : `Rejected by ${currentUser.name} — requester notified.`);

      setNotifications((prev) => [
        {
          id: createUniqueId('notif-apr'),
          kind: 'task',
          title: `${req.code} · ${isApproved ? 'Approved' : 'Rejected'}: ${req.title}`,
          preview: decisionDetail,
          actorId: currentUser.id,
          recipientId: req.requesterId,
          timestamp: 'Just now',
          unread: true,
          targetModule: 'approvals',
          targetEntityId: req.id,
        },
        ...prev,
      ]);

      const linkedChannel = req.chatChannelId
        ? channels.find((c) => c.id === req.chatChannelId)
        : undefined;
      if (linkedChannel) {
        const statusMsg: ChatMessage = {
          id: createUniqueId('msg-apr'),
          channelId: linkedChannel.id,
          senderId: currentUser.id,
          timestamp: nowTimeStr(),
          content: `${isApproved ? 'Approved' : 'Rejected'} ${req.code} (**${req.title}**): ${decisionDetail}`,
          approvalId: req.id,
        };
        setMessages((prev) => [...prev, statusMsg]);
        setChannels((prev) =>
          prev.map((c) => {
            if (c.id !== linkedChannel.id) return c;
            const nextUnread = { ...c.unreadByUser };
            for (const memberId of c.memberIds) {
              if (memberId !== currentUser.id) {
                nextUnread[memberId] = (nextUnread[memberId] ?? 0) + 1;
              }
            }
            nextUnread[currentUser.id] = 0;
            return { ...c, unreadByUser: nextUnread };
          })
        );
      }

      appendAudit(
        'APPROVAL',
        isApproved ? 'APPROVAL_GRANTED' : 'APPROVAL_REJECTED',
        `${req.code} · ${req.title}`,
        'Status synced live across Approvals Inbox, Chat card, and Base archive.',
        'RECORDED'
      );
      showToast(
        isApproved ? `Approved ${req.code}` : `Rejected ${req.code}`,
        'Synced live across Chat action card, Approvals Inbox, and Audit Logs.',
        'success'
      );
    },
    [approvals, channels, currentUser, getUserById, appendAudit, showToast]
  );

  const createApprovalRequest = useCallback(
    (input: {
      title: string;
      category: ApprovalRequest['category'];
      amount?: string;
      summary: string;
    }): ApprovalRequest | null => {
      if (currentUser.orgRole === 'guest') {
        appendAudit(
          'PERMISSION',
          'APPROVAL_CREATE_DENIED',
          input.title.trim() || 'Approval Request',
          `${currentUser.name} attempted to submit an approval request as an external guest.`,
          'BLOCKED'
        );
        showToast(
          'Request restricted',
          'External guest accounts cannot submit internal approval requests.',
          'info'
        );
        return null;
      }

      const trimmedTitle = input.title.trim();
      if (!trimmedTitle) return null;
      const trimmedSummary = input.summary.trim() || trimmedTitle;
      const trimmedAmount = input.amount?.trim() || undefined;

      const route = resolveApprovalRoute({
        requester: currentUser,
        category: input.category,
        users,
        teams,
        channels,
        assets,
        spaces,
      });

      const chain: ApprovalRequest['chain'] = route.chain.map((step, idx) =>
        idx === 0 ? { ...step, timestamp: nowTimeStr() } : step
      );
      const destChannelId = route.chatChannelId;
      const destChannel = destChannelId
        ? channels.find((c) => c.id === destChannelId)
        : undefined;

      const maxCodeNum = approvals.reduce((max, apr) => {
        const match = apr.code.match(/(\d+)$/);
        if (!match) return max;
        const parsed = Number.parseInt(match[1], 10);
        return Number.isNaN(parsed) ? max : Math.max(max, parsed);
      }, 44);
      const nextNum = maxCodeNum + 1;
      const linkedBaseRecord = route.archiveBaseId
        ? baseRecords.find((r) => r.tableId === route.archiveBaseId)
        : undefined;

      const created: ApprovalRequest = {
        id: createUniqueId('apr'),
        code: `APR-2026-${String(nextNum).padStart(3, '0')}`,
        title: trimmedTitle,
        category: input.category,
        requesterId: currentUser.id,
        amount: trimmedAmount,
        summary: trimmedSummary,
        submittedAt: 'Just now',
        status: 'pending',
        chain,
        chatChannelId: destChannelId,
        archiveBaseId: route.archiveBaseId,
        ...(linkedBaseRecord ? { baseRecordId: linkedBaseRecord.id } : {}),
      };

      setApprovals((prev) => [created, ...prev]);
      setSelectedApprovalId(created.id);
      setApprovalsFilter('all');

      if (destChannel && canViewChannel(currentUser, destChannel)) {
        const chatMsg: ChatMessage = {
          id: createUniqueId('msg-apr'),
          channelId: destChannel.id,
          senderId: currentUser.id,
          timestamp: nowTimeStr(),
          content: `Submitted ${created.code} (${created.category}) for review: **${created.title}**${created.amount ? ` · ${created.amount}` : ''}`,
          approvalId: created.id,
        };
        setMessages((prev) => [...prev, chatMsg]);
        setChannels((prev) =>
          prev.map((c) => {
            if (c.id !== destChannel.id) return c;
            const nextUnread = { ...c.unreadByUser };
            for (const memberId of c.memberIds) {
              if (memberId !== currentUser.id) {
                nextUnread[memberId] = (nextUnread[memberId] ?? 0) + 1;
              }
            }
            nextUnread[currentUser.id] = 0;
            return { ...c, unreadByUser: nextUnread };
          })
        );
      }

      const currentApproverStep = chain.find((s) => s.state === 'current');
      if (currentApproverStep) {
        setNotifications((prev) => [
          {
            id: createUniqueId('notif-apr'),
            kind: 'task',
            title: `${created.code} · Approval requested: ${created.title}`,
            preview: `${currentUser.name} submitted a ${created.category} request routed to you.`,
            actorId: currentUser.id,
            recipientId: currentApproverStep.approverId,
            timestamp: 'Just now',
            unread: true,
            targetModule: 'approvals',
            targetEntityId: created.id,
          },
          ...prev,
        ]);
      }

      appendAudit(
        'APPROVAL',
        'APPROVAL_SUBMITTED',
        `${created.code} · ${created.title}`,
        `Routed to ${route.firstApprover.name}${route.secondApprover ? ` → ${route.secondApprover.name}` : ''}.`,
        'RECORDED'
      );
      showToast(
        `Submitted ${created.code}`,
        `Routed to ${route.firstApprover.name} for review.`,
        'success'
      );
      return created;
    },
    [
      currentUser,
      users,
      teams,
      channels,
      assets,
      spaces,
      approvals,
      baseRecords,
      appendAudit,
      showToast,
    ]
  );

  const setWatermarkEnabled = useCallback(
    (enabled: boolean) => {
      setWatermarkEnabledState(enabled);
      appendAudit(
        'DLP',
        enabled ? 'DYNAMIC_WATERMARK_ENABLED' : 'DYNAMIC_WATERMARK_DISABLED',
        'Workspace & Meetings UI',
        enabled
          ? 'Enabled non-removable user identity overlay across active sessions.'
          : 'Disabled dynamic watermark preview.',
        'RECORDED'
      );
      showToast(
        enabled ? 'Dynamic Watermark Active' : 'Dynamic Watermark Off',
        enabled ? 'User identity overlay is now enforced across Workspace.' : 'Overlay removed.',
        'info'
      );
    },
    [appendAudit, showToast]
  );

  const setAiProvider = useCallback(
    (mode: AiProviderMode) => {
      setAiProviderState(mode);
      const label =
        mode === 'managed_cloud'
          ? 'Achilles Managed Cloud'
          : mode === 'byok'
            ? 'Enterprise BYOK (OpenAI / Anthropic / Gemini)'
            : 'Private LLM (Self-Hosted Ollama / vLLM)';
      appendAudit('AI_RAG', 'LLM_PROVIDER_SWITCHED', label, 'Updated LLM routing for workspace.', 'ALLOWED');
      showToast('AI Provider updated', `Copilot now routing via ${label}.`, 'ai');
    },
    [appendAudit, showToast]
  );

  const toggleAiExcludedFolder = useCallback(
    (folderId: string) => {
      setAiExcludedFolders((prev) =>
        prev.map((f) => (f.id === folderId ? { ...f, excluded: !f.excluded } : f))
      );
      const target = aiExcludedFolders.find((f) => f.id === folderId);
      if (target) {
        const nextVal = !target.excluded;
        appendAudit(
          'AI_RAG',
          nextVal ? 'FOLDER_EXCLUDED_FROM_RAG' : 'FOLDER_INCLUDED_IN_RAG',
          target.name,
          nextVal
            ? 'Removed from AI search index immediately.'
            : 'Re-indexed for permission-aware Copilot retrieval.',
          'RECORDED'
        );
      }
    },
    [aiExcludedFolders, appendAudit]
  );

  const navigateToEntity = useCallback(
    (module: ModuleId, entityId?: string) => {
      setAppMode('prototype');
      if (module === 'admin' && !canAccessAdminConsole(currentUser)) {
        appendAudit(
          'PERMISSION',
          'ADMIN_ROUTE_DENIED',
          'Admin Console',
          `${currentUser.name} attempted deep-link navigation to Admin Console without authorization.`,
          'BLOCKED'
        );
        showToast(
          'Admin Console restricted',
          'Only workspace Owners and Admins can access Organization & Security controls.',
          'info'
        );
        setActiveModuleState('home');
        return;
      }

      if (module === 'workspace') {
        if (entityId) {
          const targetAsset = assets.find((a) => a.id === entityId);
          if (!targetAsset || !canViewAsset(currentUser, targetAsset, spaces, teams)) {
            appendAudit(
              'PERMISSION',
              'ASSET_DEEP_LINK_DENIED',
              entityId,
              `${currentUser.name} attempted deep-link navigation to restricted workspace file "${entityId}".`,
              'BLOCKED'
            );
            showToast(
              'Access restricted',
              "You don't have access to this workspace file.",
              'info'
            );
            return;
          }
          setActiveModuleState('workspace');
          setActiveAssetId(targetAsset.id);
        } else {
          setActiveModuleState('workspace');
          setActiveAssetId(null);
        }
        return;
      }

      if (module === 'chat' && entityId) {
        const targetChannel = channels.find((c) => c.id === entityId);
        const dmAgent = targetChannel?.agentDmId
          ? agents.find((a) => a.id === targetChannel.agentDmId)
          : undefined;
        const allowed = Boolean(
          targetChannel &&
            canViewChannel(currentUser, targetChannel) &&
            (!targetChannel.agentDmId ||
              (dmAgent && canViewAgent(currentUser, dmAgent, teams, projects)))
        );
        if (!allowed) {
          appendAudit(
            'PERMISSION',
            'CHANNEL_DEEP_LINK_DENIED',
            entityId,
            `${currentUser.name} attempted deep-link navigation to restricted channel "${entityId}".`,
            'BLOCKED'
          );
          showToast('Access restricted', "You don't have access to this channel.", 'info');
          return;
        }
        setActiveModuleState('chat');
        setActiveChannelId(targetChannel!.id);
        return;
      }

      if (module === 'mail' && entityId) {
        const targetEmail = emails.find((e) => e.id === entityId);
        if (!targetEmail || !canViewEmail(currentUser, targetEmail)) {
          appendAudit(
            'PERMISSION',
            'EMAIL_DEEP_LINK_DENIED',
            entityId,
            `${currentUser.name} attempted deep-link navigation to restricted email "${entityId}".`,
            'BLOCKED'
          );
          showToast('Access restricted', "You don't have access to this email.", 'info');
          return;
        }
        setActiveModuleState('mail');
        setActiveEmailId(targetEmail.id);
        return;
      }

      if (module === 'meetings' && entityId) {
        const targetMeeting = meetings.find((m) => m.id === entityId);
        if (!targetMeeting || !canViewMeeting(currentUser, targetMeeting)) {
          appendAudit(
            'PERMISSION',
            'MEETING_DEEP_LINK_DENIED',
            entityId,
            `${currentUser.name} attempted deep-link navigation to restricted meeting "${entityId}".`,
            'BLOCKED'
          );
          showToast('Access restricted', "You don't have access to this meeting.", 'info');
          return;
        }
        setActiveModuleState('meetings');
        setActiveMeetingId(targetMeeting.id);
        return;
      }

      if (module === 'approvals' && entityId) {
        const targetApproval = approvals.find((a) => a.id === entityId);
        if (!targetApproval || !canViewApproval(currentUser, targetApproval)) {
          appendAudit(
            'PERMISSION',
            'APPROVAL_DEEP_LINK_DENIED',
            entityId,
            `${currentUser.name} attempted deep-link navigation to restricted approval "${entityId}".`,
            'BLOCKED'
          );
          showToast('Access restricted', "You don't have access to this approval.", 'info');
          return;
        }
        setActiveModuleState('approvals');
        setSelectedApprovalId(targetApproval.id);
        setApprovalsFilter('all');
        return;
      }

      if (module === 'agents' && entityId) {
        const targetAgent = agents.find((a) => a.id === entityId);
        if (!targetAgent || !canViewAgent(currentUser, targetAgent, teams, projects)) {
          appendAudit(
            'PERMISSION',
            'AGENT_DEEP_LINK_DENIED',
            entityId,
            `${currentUser.name} attempted deep-link navigation to restricted agent "${entityId}".`,
            'BLOCKED'
          );
          showToast('Access restricted', "You don't have access to this agent.", 'info');
          return;
        }
        setActiveModuleState('agents');
        setActiveAgentId(targetAgent.id);
        return;
      }

      if (module === 'tasks' && entityId) {
        const targetTask = tasks.find((t) => t.id === entityId);
        if (!targetTask) {
          showToast('Task unavailable', 'This task could not be found.', 'info');
          return;
        }
        let canViewTargetTask = false;
        if (targetTask.projectId) {
          const targetProj = projects.find((p) => p.id === targetTask.projectId);
          canViewTargetTask = Boolean(
            targetProj &&
              targetProj.status !== 'archived' &&
              canViewProject(currentUser, targetProj, teams)
          );
        } else {
          canViewTargetTask =
            targetTask.status === 'triage'
              ? currentUser.orgRole !== 'guest'
              : targetTask.assigneeId === currentUser.id ||
                targetTask.reporterId === currentUser.id ||
                isOrgAdmin(currentUser);
        }
        if (!canViewTargetTask) {
          appendAudit(
            'PERMISSION',
            'TASK_DEEP_LINK_DENIED',
            entityId,
            `${currentUser.name} attempted deep-link navigation to restricted task "${entityId}".`,
            'BLOCKED'
          );
          showToast('Access restricted', "You don't have access to this task.", 'info');
          return;
        }

        setActiveModuleState('tasks');
        if (targetTask.status === 'triage') {
          setTaskScope('triage');
          setSelectedTaskId(targetTask.id);
        } else if (targetTask.status === 'declined') {
          setTaskScope('reported');
          setSelectedTaskId(targetTask.id);
        } else if (targetTask.projectId && targetTask.assigneeId !== currentUser.id) {
          setTaskScope('project');
          setActiveProjectId(targetTask.projectId);
          setSelectedTaskId(targetTask.id);
        } else {
          setTaskScope('my');
          setTasksFilter(
            targetTask.completed
              ? 'completed'
              : getTaskDateBucket(targetTask.dueDate, targetTask.completed, targetTask.status)
          );
          setSelectedTaskId(targetTask.id);
        }
        return;
      }

      setActiveModuleState(module);
    },
    [
      currentUser,
      assets,
      spaces,
      teams,
      channels,
      agents,
      projects,
      emails,
      meetings,
      approvals,
      tasks,
      appendAudit,
      showToast,
      setActiveChannelId,
      setActiveEmailId,
    ]
  );

  const markNotificationRead = useCallback((id: string) => {
    setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, unread: false } : n)));
  }, []);

  const markAllNotificationsRead = useCallback(() => {
    setNotifications((prev) =>
      prev.map((n) => (canViewNotification(currentUser, n) ? { ...n, unread: false } : n))
    );
    showToast('Inbox cleared', 'All notifications marked as read.', 'info');
  }, [currentUser, showToast]);

  const toggleDnd = useCallback(() => {
    setDndEnabled((prev) => {
      const next = !prev;
      showToast(
        next ? 'Do Not Disturb enabled' : 'Do Not Disturb off',
        next ? 'Notifications paused while you focus.' : 'Notifications resumed.',
        'info'
      );
      return next;
    });
  }, [showToast]);

  const activeCopilotSession = useMemo(() => {
    const userSessions = copilotSessions.filter((s) =>
      canViewCopilotSession(currentUser, s)
    );
    const scopedSessions = userSessions.filter(
      (s) => (s.projectId ?? null) === activeProjectScope
    );
    return (
      scopedSessions.find((s) => s.id === activeCopilotSessionId) ??
      scopedSessions[0] ??
      userSessions.find((s) => s.id === activeCopilotSessionId) ??
      userSessions[0] ??
      null
    );
  }, [copilotSessions, currentUser, activeCopilotSessionId, activeProjectScope]);

  const copilotMessages = useMemo(
    () => activeCopilotSession?.messages ?? [],
    [activeCopilotSession]
  );

  const selectCopilotSession = useCallback((id: string) => {
    setActiveCopilotSessionId(id);
  }, []);

  const startNewCopilotSession = useCallback(() => {
    const id = createUniqueId('cs');
    const fresh: CopilotSession = {
      id,
      ownerId: currentUser.id,
      title: 'New chat',
      updatedAt: 'Just now',
      messages: [],
      projectId: activeProjectScope ?? undefined,
    };
    setCopilotSessions((prev) => [fresh, ...prev]);
    setActiveCopilotSessionId(id);
  }, [activeProjectScope, currentUser.id]);

  const deleteCopilotSession = useCallback(
    (id: string) => {
      setCopilotSessions((prev) => {
        const target = prev.find((s) => s.id === id);
        const targetScope = target?.projectId ?? null;
        const remaining = prev.filter((s) => s.id !== id);
        const scopedRemaining = remaining.filter(
          (s) =>
            canViewCopilotSession(currentUser, s) &&
            (s.projectId ?? null) === targetScope
        );
        if (scopedRemaining.length === 0) {
          const fallback: CopilotSession = {
            id: createUniqueId('cs'),
            ownerId: currentUser.id,
            title: 'New chat',
            updatedAt: 'Just now',
            messages: [],
            projectId: targetScope ?? undefined,
          };
          if (activeCopilotSessionId === id || targetScope === activeProjectScope) {
            setActiveCopilotSessionId(fallback.id);
          }
          return [fallback, ...remaining];
        }
        if (activeCopilotSessionId === id) {
          setActiveCopilotSessionId(scopedRemaining[0].id);
        }
        return remaining;
      });
    },
    [activeCopilotSessionId, activeProjectScope, currentUser]
  );

  const sendCopilotPrompt = useCallback(
    (prompt: string, scopeOverride?: CopilotScope) => {
      const trimmed = prompt.trim();
      if (!trimmed) return;
      const effectiveScope: CopilotScope = scopeOverride ?? copilotScope;
      const scopedProject = activeProjectScope
        ? projects.find(
            (p) =>
              p.id === activeProjectScope &&
              p.status !== 'archived' &&
              canViewProject(currentUser, p, teams)
          )
        : undefined;
      const scopedAssets = scopedProject
        ? assets.filter((a) => a.projectIds?.includes(scopedProject.id))
        : assets;
      const visibleTasks = tasks.filter((t) => {
        if (t.projectId) {
          const proj = projects.find((p) => p.id === t.projectId);
          return Boolean(
            proj && proj.status !== 'archived' && canViewProject(currentUser, proj, teams)
          );
        }
        return (
          t.assigneeId === currentUser.id ||
          t.reporterId === currentUser.id ||
          canTriageProject(currentUser, undefined, teams)
        );
      });
      const scopedTasks = scopedProject
        ? visibleTasks.filter((t) => t.projectId === scopedProject.id)
        : visibleTasks;
      const projectNote = scopedProject
        ? `\n\n_Scoped to **${scopedProject.name}**._`
        : '';

      const userMsg: CopilotMessage = {
        id: createUniqueId('cp-u'),
        role: 'user',
        timestamp: nowTimeStr(),
        content: trimmed,
      };
      const lower = trimmed.toLowerCase();

      const filterCitations = (candidates: CopilotCitation[]): CopilotCitation[] =>
        candidates.filter((c) => {
          if (c.module === 'workspace') {
            if (!c.entityId) return false;
            const asset = assets.find((a) => a.id === c.entityId);
            if (!asset) return false;
            if (scopedProject && !asset.projectIds?.includes(scopedProject.id)) return false;
            return canAiRetrieveAsset(currentUser, asset, spaces, teams, aiExcludedFolders).allowed;
          }
          if (c.module === 'tasks') {
            if (!c.entityId) return true;
            const task = tasks.find((t) => t.id === c.entityId);
            if (!task) return false;
            if (scopedProject && task.projectId !== scopedProject.id) return false;
            if (task.projectId) {
              const proj = projects.find((p) => p.id === task.projectId);
              return Boolean(
                proj && proj.status !== 'archived' && canViewProject(currentUser, proj, teams)
              );
            }
            return (
              task.assigneeId === currentUser.id ||
              task.reporterId === currentUser.id ||
              canTriageProject(currentUser, undefined, teams)
            );
          }
          if (c.module === 'chat') {
            if (!c.entityId) return false;
            const channel = channels.find((ch) => ch.id === c.entityId);
            return Boolean(channel && canViewChannel(currentUser, channel));
          }
          if (c.module === 'mail') {
            if (!c.entityId) return false;
            const email = emails.find((e) => e.id === c.entityId);
            return Boolean(email && canViewEmail(currentUser, email));
          }
          if (c.module === 'approvals') {
            if (!c.entityId) {
              return approvals.some((a) => canViewApproval(currentUser, a));
            }
            const approval = approvals.find((a) => a.id === c.entityId);
            return Boolean(approval && canViewApproval(currentUser, approval));
          }
          if (c.module === 'meetings') {
            if (!c.entityId) return false;
            const meeting = meetings.find((m) => m.id === c.entityId);
            return Boolean(meeting && canViewMeeting(currentUser, meeting));
          }
          return true;
        });

      const accessibleScopedAssets = scopedAssets.filter(
        (a) => canAiRetrieveAsset(currentUser, a, spaces, teams, aiExcludedFolders).allowed
      );
      const firstAccessibleAsset = accessibleScopedAssets[0];
      const firstViewableMeeting = meetings.find((m) => canViewMeeting(currentUser, m));
      const guestCollaboratorIds =
        currentUser.orgRole === 'guest'
          ? Array.from(
              getCollaboratorIdsForGuest(currentUser, channels, projects, spaces, teams)
            )
          : [];
      const defaultScheduleAttendees =
        currentUser.orgRole === 'guest'
          ? [currentUser.id, ...guestCollaboratorIds.slice(0, 3)]
          : Array.from(
              new Set([
                currentUser.id,
                ...users
                  .filter((u) => u.orgRole !== 'guest' && u.id !== currentUser.id)
                  .slice(0, 4)
                  .map((u) => u.id),
              ])
            );
      const todayIso = getTodayIso();
      const weekDates = getWeekDates(todayIso, organization.calendarSettings.weekStartsOn);
      const workingDaysSet = new Set(organization.calendarSettings.workingDays);
      const holidayDatesSet = new Set(
        organization.calendarSettings.holidays.map((h) => h.date)
      );
      const smartSlotDateIso =
        weekDates.find(
          (d) => d > todayIso && workingDaysSet.has(getWeekday(d)) && !holidayDatesSet.has(d)
        ) ??
        weekDates.find(
          (d) => workingDaysSet.has(getWeekday(d)) && !holidayDatesSet.has(d)
        ) ??
        addDays(todayIso, 1);
      const smartSlotHour = Math.max(
        organization.calendarSettings.workStartHour,
        Math.min(11, organization.calendarSettings.workEndHour - 1)
      );
      const smartRoom =
        currentUser.orgRole === 'guest'
          ? undefined
          : meetingRooms.find(
              (r) =>
                getRoomConflicts(
                  calendarEvents,
                  r.id,
                  smartSlotDateIso,
                  smartSlotHour,
                  1
                ).length === 0
            ) ?? meetingRooms[0];
      const smartDateShort = formatShortDate(smartSlotDateIso);
      const smartTimeRange = `${formatHour(smartSlotHour)}–${formatHour(smartSlotHour + 1)}`;
      const defaultScheduleLocation =
        currentUser.orgRole === 'guest'
          ? 'Virtual Meeting Link · External'
          : smartRoom
            ? `${smartRoom.name} (${smartRoom.floor})`
            : 'Video Meeting · Auto-booked';

      const makeRefusal = (
        reason: 'no_space_access' | 'confidential_excluded' | 'folder_excluded'
      ): CopilotMessage => {
        const reasonDetail =
          reason === 'confidential_excluded'
            ? 'This file is marked confidential and isn’t available to Copilot.'
            : reason === 'folder_excluded'
              ? 'This folder is excluded from Copilot search in your organization settings.'
              : `You don’t have access to those files under **${currentUser.name}**’s workspace permissions.`;
        return {
          id: createUniqueId('cp-a'),
          role: 'assistant',
          timestamp: nowTimeStr(),
          content: `**Access Restricted**\n\n${reasonDetail}\n\nTry asking about files in Spaces or projects you belong to.`,
          citations: [],
        };
      };

      const hasHrCompTopic =
        /\b(hr|compensation|salary|salaries|payroll|pay band|equity band|bonus)\b/i.test(lower);
      const hasLegalTopic = /\b(legal|contract|contracts|nda|counsel)\b/i.test(lower);
      const hasExecTopic =
        /\b(executive|m&a|merger|acquisition|board packet|confidential)\b/i.test(lower);
      const hasBudgetTopic =
        /\b(budget|forecast|variance|formula|sheet|cost|spend)\b/i.test(lower);
      const hasProductAssetTopic =
        /\b(product launch|launch plan|roadmap|kickoff deck)\b/i.test(lower);

      const matchedExcludedFolder = aiExcludedFolders.find(
        (f) =>
          f.excluded &&
          (lower.includes(f.name.toLowerCase()) || lower.includes(f.department.toLowerCase()))
      );
      const mentionedAssets = scopedAssets.filter((a) => lower.includes(a.title.toLowerCase()));

      let reply: CopilotMessage | null = null;
      let blockedReason: 'no_space_access' | 'confidential_excluded' | 'folder_excluded' | null =
        null;

      if (hasHrCompTopic) {
        blockedReason = 'confidential_excluded';
        reply = makeRefusal(blockedReason);
      } else if (hasLegalTopic || matchedExcludedFolder) {
        blockedReason = 'folder_excluded';
        reply = makeRefusal(blockedReason);
      } else if (mentionedAssets.length > 0) {
        const checks = mentionedAssets.map((a) => ({
          asset: a,
          check: canAiRetrieveAsset(currentUser, a, spaces, teams, aiExcludedFolders),
        }));
        const allowedAssets = checks.filter((item) => item.check.allowed).map((item) => item.asset);
        if (allowedAssets.length === 0) {
          blockedReason = checks[0].check.reason ?? 'no_space_access';
          reply = makeRefusal(blockedReason);
        } else if (
          lower.includes('summar') ||
          lower.includes('review') ||
          lower.includes('about') ||
          lower.includes('explain') ||
          effectiveScope === 'files'
        ) {
          const targetAsset = allowedAssets[0];
          const owner = getUserById(targetAsset.ownerId);
          const space = targetAsset.spaceId
            ? spaces.find((s) => s.id === targetAsset.spaceId)
            : undefined;
          const extraDetail =
            targetAsset.type === 'base'
              ? `\n\nCurrently tracking **${baseRecords.filter((r) => r.tableId === targetAsset.id).length} initiatives** across Backlog, In Progress, Review, and Done.`
              : targetAsset.type === 'sheet' && targetAsset.templateKind === 'budget'
                ? '\n\nPlanned Q4 spend is **$24,500** with **$18,200** used so far (**$6,300 remaining**).'
                : targetAsset.type === 'doc' && targetAsset.embeddedBaseId
                  ? '\n\nCovers the Q4 rollout timeline, Mobile App Beta QA dates, and launch ownership across Product, Design, and Engineering.'
                  : targetAsset.type === 'slide'
                    ? `\n\nIncludes live KPI charts linked to Workspace Bases${targetAsset.guests.length > 0 ? `, with cover notes from **${targetAsset.guests[0].name}**` : ''}.`
                    : '';
          reply = {
            id: createUniqueId('cp-a'),
            role: 'assistant',
            timestamp: nowTimeStr(),
            content: `**${targetAsset.title}**\n\n${targetAsset.description}${extraDetail}\n\nOwner: **${owner.name}** · Updated ${targetAsset.updatedAt}${space ? ` · Space: **${space.name}**` : ''}${projectNote}`,
            citations: filterCitations([
              { label: targetAsset.title, module: 'workspace', entityId: targetAsset.id },
            ]),
            actionProposal: {
              id: createUniqueId('act'),
              kind: 'create_task',
              label: 'Create',
              description: `Review ${targetAsset.title} and share follow-up notes`,
              payload: {
                title: `Review ${targetAsset.title}`,
                dueDate: WORKSPACE_TODAY_ISO,
              },
            },
          };
        }
      }

      if (!reply && hasExecTopic) {
        const execAsset = scopedAssets.find(
          (a) =>
            !a.aiExcluded &&
            a.linkAccess === 'private' &&
            spaces.some(
              (s) =>
                s.id === a.spaceId &&
                s.visibility === 'private' &&
                /exec|confidential|strategy/i.test(s.name)
            )
        );
        if (!scopedProject || execAsset) {
          const execCheck = execAsset
            ? canAiRetrieveAsset(currentUser, execAsset, spaces, teams, aiExcludedFolders)
            : { allowed: false as const, reason: 'no_space_access' as const };
          if (!execCheck.allowed || !execAsset) {
            blockedReason = execCheck.reason ?? 'no_space_access';
            reply = makeRefusal(blockedReason);
          } else {
            const execSpace = execAsset.spaceId
              ? spaces.find((s) => s.id === execAsset.spaceId)
              : undefined;
            reply = {
              id: createUniqueId('cp-a'),
              role: 'assistant',
              timestamp: nowTimeStr(),
              content:
                `**${execAsset.title}:**\n1. Strategic partnership diligence is on schedule for Q4 board review.\n2. Shared only with **${execSpace?.name ?? 'Confidential Space'}** members.${projectNote}`,
              citations: filterCitations([
                { label: execAsset.title, module: 'workspace', entityId: execAsset.id },
              ]),
            };
          }
        }
      }

      if (!reply && hasBudgetTopic && !lower.includes('launch update')) {
        const budgetAsset = scopedAssets.find(
          (a) => a.type === 'sheet' && (a.templateKind === 'budget' || /budget/i.test(a.title))
        );
        const roadmapBase = accessibleScopedAssets.find(
          (a) => a.type === 'base' && (a.templateKind === 'roadmap' || /roadmap/i.test(a.title))
        );
        if (!scopedProject || budgetAsset) {
          const budgetCheck = budgetAsset
            ? canAiRetrieveAsset(currentUser, budgetAsset, spaces, teams, aiExcludedFolders)
            : { allowed: false as const, reason: 'no_space_access' as const };
          if (!budgetCheck.allowed || !budgetAsset) {
            blockedReason = budgetCheck.reason ?? 'no_space_access';
            reply = makeRefusal(blockedReason);
          } else {
            const budgetCitations: CopilotCitation[] = [
              { label: budgetAsset.title, module: 'workspace', entityId: budgetAsset.id },
            ];
            if (roadmapBase) {
              budgetCitations.push({
                label: roadmapBase.title,
                module: 'workspace',
                entityId: roadmapBase.id,
              });
            }
            reply = {
              id: createUniqueId('cp-a'),
              role: 'assistant',
              timestamp: nowTimeStr(),
              content:
                `Based on **${budgetAsset.title}**, total planned budget is **$24,500** with **$18,200** spent so far (**$6,300 remaining**).\n\nSuggested formula for budget variance:\n\`=(B7-C7)/B7\`${projectNote}`,
              citations: filterCitations(budgetCitations),
            };
          }
        }
      }

      if (!reply && hasProductAssetTopic && !lower.includes('launch update')) {
        const prodDoc = scopedAssets.find(
          (a) => a.type === 'doc' && Boolean(a.embeddedBaseId)
        );
        const prodBase = scopedAssets.find(
          (a) => a.type === 'base' && (a.templateKind === 'roadmap' || /roadmap/i.test(a.title))
        );
        if (prodDoc || prodBase) {
          const docCheck = prodDoc
            ? canAiRetrieveAsset(currentUser, prodDoc, spaces, teams, aiExcludedFolders)
            : { allowed: false as const, reason: 'no_space_access' as const };
          const baseCheck = prodBase
            ? canAiRetrieveAsset(currentUser, prodBase, spaces, teams, aiExcludedFolders)
            : { allowed: false as const, reason: 'no_space_access' as const };
          if (!docCheck.allowed && !baseCheck.allowed) {
            blockedReason = docCheck.reason ?? baseCheck.reason ?? 'no_space_access';
            reply = makeRefusal(blockedReason);
          }
        }
      }

      if (!reply) {
        if (lower.includes('unread') || lower.includes('inbox')) {
          const unreadNotifs = notifications.filter(
            (n) => canViewNotification(currentUser, n) && n.unread
          );
          const unreadEmails = emails.filter(
            (e) => canViewEmail(currentUser, e) && e.folder === 'inbox' && e.unread
          );
          const pendingAprs = approvals.filter((a) => isApprovalPendingForUser(currentUser, a));
          const unreadChs = channels.filter(
            (c) => canViewChannel(currentUser, c) && getChannelUnreadCount(c, currentUser.id) > 0
          );

          const notifLines = unreadNotifs
            .slice(0, 3)
            .map((n, idx) => `${idx + 1}. **${n.title}** — ${n.preview}`)
            .join('\n');

          const topCh = unreadChs[0];
          const topEmail = unreadEmails[0];
          const dynamicCitations: CopilotCitation[] = [];
          if (topCh) {
            dynamicCitations.push({
              label: topCh.kind === 'channel' ? `#${topCh.name}` : topCh.name,
              module: 'chat',
              entityId: topCh.id,
            });
          }
          if (topEmail) {
            dynamicCitations.push({
              label: topEmail.subject,
              module: 'mail',
              entityId: topEmail.id,
            });
          }
          if (firstAccessibleAsset) {
            dynamicCitations.push({
              label: firstAccessibleAsset.title,
              module: 'workspace',
              entityId: firstAccessibleAsset.id,
            });
          }

          const totalUnreadChat = unreadChs.reduce(
            (s, c) => s + getChannelUnreadCount(c, currentUser.id),
            0
          );

          reply = {
            id: createUniqueId('cp-a'),
            role: 'assistant',
            timestamp: nowTimeStr(),
            content:
              `Here’s your unread summary (**${unreadNotifs.length} alert${unreadNotifs.length === 1 ? '' : 's'}**, **${unreadEmails.length} email${unreadEmails.length === 1 ? '' : 's'}**, **${totalUnreadChat} unread chat messages**):\n\n` +
              (notifLines ? `${notifLines}\n\n` : '') +
              `Plus **${pendingAprs.length} approval${pendingAprs.length === 1 ? '' : 's'}** waiting on your sign-off (${pendingAprs.map((a) => a.title).join(', ') || 'none'}).${projectNote}`,
            citations: filterCitations(dynamicCitations),
            actionProposal: topEmail
              ? {
                  id: createUniqueId('act'),
                  kind: 'create_task',
                  label: 'Create',
                  description: `Follow up on "${topEmail.subject}" from ${topEmail.fromName} (Due Today)`,
                  payload: {
                    title: `Follow up: ${topEmail.subject}`,
                    dueDate: WORKSPACE_TODAY_ISO,
                  },
                }
              : undefined,
          };
        } else if (lower.includes('approval')) {
          const pendingAprs = approvals.filter((a) => isApprovalPendingForUser(currentUser, a));
          const matchedApr =
            pendingAprs.find((a) => lower.includes(a.title.toLowerCase())) ?? pendingAprs[0];

          if (!matchedApr) {
            reply = {
              id: createUniqueId('cp-a'),
              role: 'assistant',
              timestamp: nowTimeStr(),
              content:
                'You’re all caught up — there are **no pending approvals** waiting on you right now.',
              citations: filterCitations([{ label: 'Approvals', module: 'approvals' }]),
            };
          } else {
            const reqUser = getUserById(matchedApr.requesterId);
            const otherCount = pendingAprs.length - 1;
            const summaryLines = pendingAprs
              .map((a, idx) => {
                const u = getUserById(a.requesterId);
                return `${idx + 1}. **${a.title}** (${a.code}) — ${u.name}${a.amount ? ` · ${a.amount}` : ''}\n   ${a.summary}`;
              })
              .join('\n');
            const linkedChannel = matchedApr.chatChannelId
              ? channels.find(
                  (c) => c.id === matchedApr.chatChannelId && canViewChannel(currentUser, c)
                )
              : undefined;
            const approvalCitations: CopilotCitation[] = [
              { label: matchedApr.code, module: 'approvals', entityId: matchedApr.id },
            ];
            if (linkedChannel) {
              approvalCitations.push({
                label:
                  linkedChannel.kind === 'channel'
                    ? `#${linkedChannel.name}`
                    : linkedChannel.name,
                module: 'chat',
                entityId: linkedChannel.id,
              });
            }
            reply = {
              id: createUniqueId('cp-a'),
              role: 'assistant',
              timestamp: nowTimeStr(),
              content:
                `**${pendingAprs.length} pending approval${pendingAprs.length === 1 ? '' : 's'}** ready for your decision:\n\n${summaryLines}` +
                (otherCount > 0 ? `\n\nI’ve queued **${matchedApr.title}** (${reqUser.name}) below if you want to approve it right away.` : '') +
                projectNote,
              citations: filterCitations(approvalCitations),
              actionProposal: {
                id: createUniqueId('act'),
                kind: 'approve_request',
                label: 'Approve',
                description: `${matchedApr.title} · Requested by ${reqUser.name}${matchedApr.amount ? ` (${matchedApr.amount})` : ''}`,
                payload: {
                  title: matchedApr.title,
                  approvalId: matchedApr.id,
                },
              },
            };
          }
        } else if (
          lower.includes('overdue') ||
          lower.includes('task') ||
          effectiveScope === 'tasks'
        ) {
          const openList = scopedTasks
            .filter(
              (t) =>
                !t.completed &&
                t.issueType !== 'epic' &&
                t.status !== 'triage' &&
                t.status !== 'declined'
            )
            .sort(compareByDueDate);
          const overdueList = openList.filter((t) =>
            isTaskOverdue(t.dueDate, t.completed, t.status)
          );
          const todayList = openList.filter((t) =>
            isTaskDueToday(t.dueDate, t.completed, t.status)
          );

          const lines = [
            ...overdueList.map((t) => {
              const u = getUserById(t.assigneeId);
              return `• **${t.key ? `${t.key} ` : ''}${t.title}** — Overdue (${t.dueDate}) · ${u.name}`;
            }),
            ...todayList.slice(0, 3).map((t) => {
              const u = getUserById(t.assigneeId);
              return `• **${t.key ? `${t.key} ` : ''}${t.title}** — Due today · ${u.name}`;
            }),
          ].join('\n');

          const topTask = overdueList[0] ?? todayList[0] ?? openList[0];
          const taskCitations: CopilotCitation[] = [
            ...(topTask
              ? [{ label: topTask.key ?? topTask.title, module: 'tasks' as ModuleId, entityId: topTask.id }]
              : [{ label: 'Tasks', module: 'tasks' as ModuleId }]),
          ];
          if (firstViewableMeeting) {
            taskCitations.push({
              label: firstViewableMeeting.title,
              module: 'meetings',
              entityId: firstViewableMeeting.id,
            });
          }

          reply = {
            id: createUniqueId('cp-a'),
            role: 'assistant',
            timestamp: nowTimeStr(),
            content:
              `${scopedProject ? `In **${scopedProject.name}**, you have` : 'You have'} **${overdueList.length} overdue** and **${todayList.length} due today** across visible open tasks:\n\n` +
              (lines || 'All visible tasks are on schedule.') +
              projectNote,
            citations: filterCitations(taskCitations),
            actionProposal: topTask
              ? {
                  id: createUniqueId('act'),
                  kind: 'schedule_meeting',
                  label: 'Confirm',
                  description: `Book a 30m check-in to unblock ${topTask.key ?? topTask.title}`,
                  payload: {
                    title: `Unblock: ${topTask.title}`,
                    date: smartSlotDateIso,
                    dayIndex: getCompatDayIndex(smartSlotDateIso),
                    startHour: smartSlotHour,
                    roomId: smartRoom?.id,
                    location: defaultScheduleLocation,
                    attendeeIds: defaultScheduleAttendees,
                  },
                }
              : undefined,
          };
        } else if (lower.includes('draft') || lower.includes('launch update')) {
          const prodDoc = scopedAssets.find(
            (a) => a.type === 'doc' && Boolean(a.embeddedBaseId)
          );
          const prodBase = scopedAssets.find(
            (a) => a.type === 'base' && (a.templateKind === 'roadmap' || /roadmap/i.test(a.title))
          );
          if (!scopedProject || prodDoc || prodBase) {
            const docAllowed = prodDoc
              ? canAiRetrieveAsset(currentUser, prodDoc, spaces, teams, aiExcludedFolders).allowed
              : false;
            const baseAllowed = prodBase
              ? canAiRetrieveAsset(currentUser, prodBase, spaces, teams, aiExcludedFolders).allowed
              : false;

            if (!docAllowed && !baseAllowed) {
              blockedReason = 'no_space_access';
              reply = makeRefusal(blockedReason);
            } else {
              const launchCitations: CopilotCitation[] = [];
              if (prodDoc && docAllowed) {
                launchCitations.push({
                  label: prodDoc.title,
                  module: 'workspace',
                  entityId: prodDoc.id,
                });
              }
              if (prodBase && baseAllowed) {
                launchCitations.push({
                  label: prodBase.title,
                  module: 'workspace',
                  entityId: prodBase.id,
                });
              }
              if (firstViewableMeeting) {
                launchCitations.push({
                  label: firstViewableMeeting.title,
                  module: 'meetings',
                  entityId: firstViewableMeeting.id,
                });
              }
              const primaryDoc =
                (prodDoc && docAllowed ? prodDoc : undefined) ??
                (prodBase && baseAllowed ? prodBase : undefined);
              const draftTitle = scopedProject?.name ?? primaryDoc?.title ?? organization.name;
              reply = {
                id: createUniqueId('cp-a'),
                role: 'assistant',
                timestamp: nowTimeStr(),
                content:
                  `**Draft: ${draftTitle} Update**\n\n` +
                  'Hi team — here’s where we stand for Q4:\n' +
                  '• **Checkout Redesign:** Final mobile spacing review with Design wraps this week.\n' +
                  '• **Mobile App Beta:** iOS smoke test passed; final Android offline check in progress.\n' +
                  '• **Launch Readiness:** Help Center updates and customer newsletter are queued ahead of Tuesday’s rollout.\n\n' +
                  'Let me know if you want to adjust dates before we post to `#General`.' +
                  projectNote,
                citations: filterCitations(launchCitations),
                actionProposal: {
                  id: createUniqueId('act'),
                  kind: 'create_task',
                  label: 'Create',
                  description: 'Publish Q4 Launch update to #General & customer newsletter',
                  payload: {
                    title: 'Publish Q4 Launch update to #General',
                    dueDate: addDaysIso(WORKSPACE_TODAY_ISO, 1),
                  },
                },
              };
            }
          }
        } else if (
          lower.includes('schedule') ||
          lower.includes('calendar') ||
          lower.includes('slot') ||
          lower.includes('meeting')
        ) {
          const scheduleCitations: CopilotCitation[] = [
            { label: 'Work Week Calendar', module: 'calendar' },
          ];
          if (firstAccessibleAsset) {
            scheduleCitations.push({
              label: firstAccessibleAsset.title,
              module: 'workspace',
              entityId: firstAccessibleAsset.id,
            });
          }

          if (currentUser.orgRole === 'guest') {
            const collabUsers = guestCollaboratorIds
              .map((id) => users.find((u) => u.id === id))
              .filter((u): u is UserProfile => Boolean(u))
              .slice(0, 3);
            const collabLabel =
              collabUsers.length > 0
                ? collabUsers.map((u) => `**${u.name}**`).join(' and ')
                : 'your shared project contacts';
            const shortNames = collabUsers.map((u) => u.name.split(' ')[0]).join(', ') || 'Project Contact';
            reply = {
              id: createUniqueId('cp-a'),
              role: 'assistant',
              timestamp: nowTimeStr(),
              content:
                `Internal conference room booking (**${meetingRooms[0]?.name ?? 'Meeting Room'}**) is restricted for external guests. I checked shared availability with ${collabLabel} — the best conflict-free window is **${smartDateShort} at ${formatHour(smartSlotHour)}** via **Virtual Meeting Link**.` +
                projectNote,
              citations: filterCitations(scheduleCitations),
              actionProposal: {
                id: createUniqueId('act'),
                kind: 'schedule_meeting',
                label: 'Confirm',
                description: `${smartDateShort} · ${smartTimeRange} · Virtual Pilot Check-in (with ${shortNames})`,
                payload: {
                  title: 'Copilot Sync: External Pilot Check-in',
                  date: smartSlotDateIso,
                  dayIndex: getCompatDayIndex(smartSlotDateIso),
                  startHour: smartSlotHour,
                  location: 'Virtual Meeting Link · External',
                  attendeeIds: [currentUser.id, ...collabUsers.map((u) => u.id)],
                },
              },
            };
          } else {
            const attendeeIds = defaultScheduleAttendees;
            const otherParticipants = attendeeIds
              .filter((id) => id !== currentUser.id)
              .map((id) => getUserById(id));
            const participantNames = otherParticipants
              .slice(0, 3)
              .map((u) => `**${u.name}**`)
              .join(', ');
            const shortList = otherParticipants
              .slice(0, 3)
              .map((u) => u.name.split(' ')[0])
              .join(', ');
            const roomLabel = smartRoom ? `${smartRoom.name} (${smartRoom.floor})` : 'Video Meeting';
            reply = {
              id: createUniqueId('cp-a'),
              role: 'assistant',
              timestamp: nowTimeStr(),
              content:
                `I checked calendar availability across ${participantNames || 'your teammates'}. The best conflict-free window is **${smartDateShort} at ${formatHour(smartSlotHour)}** in **${smartRoom?.name ?? 'Video Meeting'}**.` +
                projectNote,
              citations: filterCitations(scheduleCitations),
              actionProposal: {
                id: createUniqueId('act'),
                kind: 'schedule_meeting',
                label: 'Confirm',
                description: `${smartDateShort} · ${smartTimeRange} · Sync Check-in (with ${shortList || 'team'})`,
                payload: {
                  title: scopedProject
                    ? `Copilot Sync: ${scopedProject.name}`
                    : `Copilot Sync: ${currentUser.departmentName} Check-in`,
                  date: smartSlotDateIso,
                  dayIndex: getCompatDayIndex(smartSlotDateIso),
                  startHour: smartSlotHour,
                  roomId: smartRoom?.id,
                  location: roomLabel,
                  attendeeIds,
                },
              },
            };
          }
        } else if (
          lower.includes('email') ||
          lower.includes('mail') ||
          lower.includes('taylor') ||
          lower.includes('deck') ||
          effectiveScope === 'comms'
        ) {
          const viewableEmails = emails.filter((e) => canViewEmail(currentUser, e));
          const viewableChannels = channels.filter((c) => canViewChannel(currentUser, c));
          const primaryEmail = viewableEmails[0];
          const primaryCh =
            viewableChannels.find((c) => c.kind === 'channel') ?? viewableChannels[0];
          const summaryBullets: string[] = [];
          viewableEmails.slice(0, 2).forEach((em) => {
            summaryBullets.push(
              `${summaryBullets.length + 1}. **${em.fromName}** — *${em.subject}*: ${em.preview}`
            );
          });
          if (primaryCh) {
            const chLabel = primaryCh.kind === 'channel' ? `#${primaryCh.name}` : primaryCh.name;
            const latestMsg = [...messages]
              .reverse()
              .find((m) => m.channelId === primaryCh.id);
            if (latestMsg) {
              const sender = getUserById(latestMsg.senderId);
              summaryBullets.push(
                `${summaryBullets.length + 1}. **${sender.name}** in **${chLabel}**: ${latestMsg.content.slice(0, 96)}${latestMsg.content.length > 96 ? '…' : ''}`
              );
            } else {
              summaryBullets.push(
                `${summaryBullets.length + 1}. Active thread in **${chLabel}** (${primaryCh.description || 'team updates'}).`
              );
            }
          }
          const commsCitations: CopilotCitation[] = [];
          if (primaryEmail) {
            commsCitations.push({
              label: primaryEmail.subject,
              module: 'mail',
              entityId: primaryEmail.id,
            });
          }
          if (firstAccessibleAsset) {
            commsCitations.push({
              label: firstAccessibleAsset.title,
              module: 'workspace',
              entityId: firstAccessibleAsset.id,
            });
          }
          if (primaryCh) {
            commsCitations.push({
              label: primaryCh.kind === 'channel' ? `#${primaryCh.name}` : primaryCh.name,
              module: 'chat',
              entityId: primaryCh.id,
            });
          }
          const followUpTitle = primaryEmail
            ? `Follow up: ${primaryEmail.subject}`
            : primaryCh
              ? `Review updates in ${primaryCh.kind === 'channel' ? `#${primaryCh.name}` : primaryCh.name}`
              : undefined;
          reply = {
            id: createUniqueId('cp-a'),
            role: 'assistant',
            timestamp: nowTimeStr(),
            content:
              (summaryBullets.length > 0
                ? `**Recent Messages & Mail:**\n${summaryBullets.join('\n')}`
                : '**Recent Messages & Mail:**\nNo visible emails or chat threads matched your current permissions.') +
              projectNote,
            citations: filterCitations(commsCitations),
            actionProposal: followUpTitle
              ? {
                  id: createUniqueId('act'),
                  kind: 'create_task',
                  label: 'Create',
                  description: `${followUpTitle} (Due in 2 days)`,
                  payload: {
                    title: followUpTitle,
                    dueDate: addDaysIso(WORKSPACE_TODAY_ISO, 2),
                  },
                }
              : undefined,
          };
        } else if (
          lower.includes('summar') ||
          lower.includes('chat') ||
          lower.includes('thread') ||
          lower.includes('product')
        ) {
          const viewableChannels = channels.filter((c) => canViewChannel(currentUser, c));
          const matchedChannel =
            viewableChannels.find((c) => lower.includes(c.name.toLowerCase())) ??
            (activeModule === 'chat'
              ? viewableChannels.find((c) => c.id === activeChannelId)
              : undefined) ??
            viewableChannels.find((c) => c.kind === 'channel') ??
            viewableChannels[0];
          const viewableApprovals = approvals.filter((a) => canViewApproval(currentUser, a));
          const relevantApproval = viewableApprovals[0];

          const channelMessages = matchedChannel
            ? messages.filter((m) => m.channelId === matchedChannel.id).slice(-3)
            : [];
          const threadLines = channelMessages.map((m, idx) => {
            const sender = getUserById(m.senderId);
            return `${idx + 1}. **${sender.name}** — ${m.content.slice(0, 110)}${m.content.length > 110 ? '…' : ''}`;
          });
          if (relevantApproval) {
            threadLines.push(
              `${threadLines.length + 1}. **${relevantApproval.title}** (${relevantApproval.code}) — ${relevantApproval.status}${relevantApproval.amount ? ` · ${relevantApproval.amount}` : ''}`
            );
          }

          const threadCitations: CopilotCitation[] = [];
          if (matchedChannel) {
            threadCitations.push({
              label:
                matchedChannel.kind === 'channel'
                  ? `#${matchedChannel.name}`
                  : matchedChannel.name,
              module: 'chat',
              entityId: matchedChannel.id,
            });
          }
          if (firstAccessibleAsset) {
            threadCitations.push({
              label: firstAccessibleAsset.title,
              module: 'workspace',
              entityId: firstAccessibleAsset.id,
            });
          }
          if (relevantApproval) {
            threadCitations.push({
              label: relevantApproval.code,
              module: 'approvals',
              entityId: relevantApproval.id,
            });
          }

          const channelTitle = matchedChannel
            ? matchedChannel.kind === 'channel'
              ? `#${matchedChannel.name}`
              : matchedChannel.name
            : 'Visible Channels';
          const actionTargetLabel = matchedChannel
            ? `Follow up on ${channelTitle} action items`
            : firstAccessibleAsset
              ? `Review ${firstAccessibleAsset.title}`
              : undefined;

          reply = {
            id: createUniqueId('cp-a'),
            role: 'assistant',
            timestamp: nowTimeStr(),
            content:
              (threadLines.length > 0
                ? `**Thread Summary (\`${channelTitle}\`):**\n${threadLines.join('\n')}`
                : `**Thread Summary (\`${channelTitle}\`):**\nNo recent messages in your accessible channels yet.`) +
              projectNote,
            citations: filterCitations(threadCitations),
            actionProposal: actionTargetLabel
              ? {
                  id: createUniqueId('act'),
                  kind: 'create_task',
                  label: 'Create',
                  description: `${actionTargetLabel} (Due Today)`,
                  payload: {
                    title: actionTargetLabel,
                    dueDate: WORKSPACE_TODAY_ISO,
                  },
                }
              : undefined,
          };
        }
      }

      if (!reply) {
        const scopedOpenTasks = scopedTasks.filter(
          (t) =>
            !t.completed &&
            t.issueType !== 'epic' &&
            t.status !== 'triage' &&
            t.status !== 'declined'
        );
        const candidateCitations: CopilotCitation[] =
          effectiveScope === 'files'
            ? accessibleScopedAssets.slice(0, 3).map((a) => ({
                label: a.title,
                module: 'workspace' as ModuleId,
                entityId: a.id,
              }))
            : [
                ...accessibleScopedAssets.slice(0, 2).map((a) => ({
                  label: a.title,
                  module: 'workspace' as ModuleId,
                  entityId: a.id,
                })),
                ...(scopedProject
                  ? scopedOpenTasks.slice(0, 1).map((t) => ({
                      label: t.key ?? t.title,
                      module: 'tasks' as ModuleId,
                      entityId: t.id,
                    }))
                  : firstViewableMeeting
                    ? [
                        {
                          label: firstViewableMeeting.title,
                          module: 'meetings' as ModuleId,
                          entityId: firstViewableMeeting.id,
                        },
                      ]
                    : []),
              ];
        const pendingCount = approvals.filter((a) =>
          isApprovalPendingForUser(currentUser, a)
        ).length;
        reply = {
          id: createUniqueId('cp-a'),
          role: 'assistant',
          timestamp: nowTimeStr(),
          content: scopedProject
            ? `I searched **${scopedProject.name}** (**${accessibleScopedAssets.length} accessible file${accessibleScopedAssets.length === 1 ? '' : 's'}** and **${scopedOpenTasks.length} open task${scopedOpenTasks.length === 1 ? '' : 's'}**). ${accessibleScopedAssets[0] ? `Most recent file activity is in **${accessibleScopedAssets[0].title}**.` : 'No files are linked to this project yet.'}`
            : effectiveScope === 'files'
              ? `I searched across **${accessibleScopedAssets.length} accessible file${accessibleScopedAssets.length === 1 ? '' : 's'}** in your workspace. Most recent updates are in **${accessibleScopedAssets[0]?.title ?? 'your shared docs'}**.`
              : `I checked your **${accessibleScopedAssets.length} accessible files**, recent messages, and meetings. You currently have **${pendingCount} pending approval${pendingCount === 1 ? '' : 's'}** waiting for review.`,
          citations: filterCitations(candidateCitations),
          actionProposal: {
            id: createUniqueId('act'),
            kind: 'create_task',
            label: 'Create',
            description: `Follow up on "${trimmed.slice(0, 46)}" in Tasks`,
            payload: {
              title: `Follow up: ${trimmed.slice(0, 64)}`,
              dueDate: addDaysIso(WORKSPACE_TODAY_ISO, 1),
            },
          },
        };
      }

      const autoTitle = trimmed.length > 36 ? `${trimmed.slice(0, 36).trim()}…` : trimmed;
      const validActiveSession =
        activeCopilotSession && canViewCopilotSession(currentUser, activeCopilotSession)
          ? activeCopilotSession
          : null;

      if (!validActiveSession) {
        const newSessionId = createUniqueId('cs');
        const createdSession: CopilotSession = {
          id: newSessionId,
          ownerId: currentUser.id,
          title: autoTitle,
          updatedAt: 'Just now',
          messages: [userMsg, reply!],
          projectId: scopedProject?.id,
        };
        setCopilotSessions((prev) => [createdSession, ...prev]);
        setActiveCopilotSessionId(newSessionId);
      } else {
        const targetSessionId = validActiveSession.id;
        setCopilotSessions((prev) =>
          prev.map((session) => {
            if (session.id !== targetSessionId) return session;
            const shouldRename = session.messages.length === 0 || session.title === 'New chat';
            return {
              ...session,
              title: shouldRename ? autoTitle : session.title,
              updatedAt: 'Just now',
              messages: [...session.messages, userMsg, reply!],
            };
          })
        );
      }

      if (blockedReason) {
        appendAudit(
          'AI_RAG',
          'COPILOT_RETRIEVAL_BLOCKED',
          'Permission & AI Exclusion Guardrail',
          `Blocked RAG retrieval for ${currentUser.name} (${blockedReason}) on prompt (${trimmed.length} chars).`,
          'BLOCKED'
        );
      } else {
        appendAudit(
          'AI_RAG',
          'COPILOT_PROMPT_EXECUTED',
          `Context: ${activeModule} (${effectiveScope}${scopedProject ? ` · ${scopedProject.key}` : ''})`,
          `Copilot response generated for ${currentUser.name}; ${reply.citations?.length ?? 0} verified source(s) cited.`,
          'ALLOWED'
        );
      }
    },
    [
      copilotScope,
      activeProjectScope,
      projects,
      assets,
      currentUser,
      spaces,
      teams,
      aiExcludedFolders,
      approvals,
      notifications,
      emails,
      channels,
      messages,
      activeChannelId,
      meetings,
      users,
      tasks,
      baseRecords,
      getUserById,
      activeModule,
      activeCopilotSession,
      appendAudit,
      organization.name,
      organization.calendarSettings,
      meetingRooms,
      calendarEvents,
    ]
  );

  const executeCopilotProposal = useCallback(
    (proposal: CopilotActionProposal, sourceLabelOverride?: string): boolean => {
      if (proposal.kind === 'create_task') {
        if (currentUser.orgRole === 'guest') {
          showToast(
            'Action restricted',
            'External guests cannot create workspace tasks.',
            'info'
          );
          return false;
        }
        const targetProjectId = proposal.payload.projectId ?? activeProjectScope ?? undefined;
        if (targetProjectId) {
          const targetProj = projects.find((p) => p.id === targetProjectId);
          if (
            !targetProj ||
            targetProj.status === 'archived' ||
            !canViewProject(currentUser, targetProj, teams)
          ) {
            showToast(
              'Action restricted',
              'You do not have permission to create tasks in that project.',
              'info'
            );
            return false;
          }
        }
        addTask({
          title: proposal.payload.title,
          dueDate: normalizeTaskDate(proposal.payload.dueDate) || WORKSPACE_TODAY_ISO,
          priority: 'high',
          ...(proposal.payload.projectId ? { projectId: proposal.payload.projectId } : {}),
          sourceType: 'personal',
          sourceLabel: sourceLabelOverride ?? 'Copilot Action',
          sourceModule: activeModule,
        });
        showToast(
          sourceLabelOverride ? `Task created via ${sourceLabelOverride}` : 'Task created via Copilot',
          proposal.payload.title,
          'ai'
        );
        return true;
      } else if (proposal.kind === 'schedule_meeting') {
        const isGuest = currentUser.orgRole === 'guest';
        const allowedGuestIds = isGuest
          ? getCollaboratorIdsForGuest(currentUser, channels, projects, spaces, teams)
          : null;
        const rawAttendees = proposal.payload.attendeeIds;
        const safeAttendees = isGuest
          ? Array.from(
              new Set([
                currentUser.id,
                ...(rawAttendees ?? Array.from(allowedGuestIds ?? [])).filter((id) =>
                  allowedGuestIds?.has(id)
                ),
              ])
            )
          : rawAttendees && rawAttendees.length > 0
            ? rawAttendees
            : users.filter((u) => u.orgRole !== 'guest').slice(0, 4).map((u) => u.id);
        const safeLocation = isGuest
          ? 'Virtual Meeting Link · External'
          : proposal.payload.location ??
            (meetingRooms[0] ? `${meetingRooms[0].name} (${meetingRooms[0].floor})` : 'Video Meeting');
        return addCalendarEvent({
          title: proposal.payload.title,
          layer: isGuest ? 'personal' : 'team',
          date: proposal.payload.date,
          dayIndex: proposal.payload.dayIndex,
          startHour: proposal.payload.startHour ?? 11,
          durationHours: 1,
          roomId: isGuest ? undefined : proposal.payload.roomId,
          location: safeLocation,
          attendeeIds: safeAttendees,
          color: 'sky',
          isAiScheduled: true,
        });
      } else if (proposal.kind === 'approve_request') {
        const req = proposal.payload.approvalId
          ? approvals.find((a) => a.id === proposal.payload.approvalId)
          : undefined;
        if (!req || !canViewApproval(currentUser, req) || !canDecideApproval(currentUser, req)) {
          showToast(
            'Approval restricted',
            'Only the current assigned approver can approve this request.',
            'info'
          );
          return false;
        }
        decideApproval(req.id, 'approved');
        return true;
      } else if (proposal.kind === 'run_ai_fill') {
        if (currentUser.orgRole === 'guest') {
          showToast(
            'Action restricted',
            'External guests cannot trigger AI Base fills.',
            'info'
          );
          return false;
        }
        return true;
      }
      return false;
    },
    [
      addTask,
      activeModule,
      activeProjectScope,
      approvals,
      showToast,
      currentUser,
      users,
      channels,
      projects,
      spaces,
      teams,
      meetingRooms,
      addCalendarEvent,
      decideApproval,
    ]
  );

  const confirmCopilotAction = useCallback(
    (messageId: string) => {
      const target = copilotMessages.find((m) => m.id === messageId);
      const proposal = target?.actionProposal;
      if (!proposal || proposal.confirmed || proposal.cancelled) return;

      const sourceAgent = target?.agentId
        ? agents.find((a) => a.id === target.agentId)
        : undefined;
      if (!executeCopilotProposal(proposal, sourceAgent?.name)) return;

      if (!activeCopilotSession || !canViewCopilotSession(currentUser, activeCopilotSession)) {
        return;
      }
      const targetSessionId = activeCopilotSession.id;
      setCopilotSessions((prev) =>
        prev.map((session) => {
          if (session.id !== targetSessionId) return session;
          return {
            ...session,
            messages: session.messages.map((m) =>
              m.id === messageId && m.actionProposal
                ? { ...m, actionProposal: { ...m.actionProposal, confirmed: true } }
                : m
            ),
          };
        })
      );
    },
    [copilotMessages, agents, executeCopilotProposal, activeCopilotSession, currentUser]
  );

  const dismissCopilotAction = useCallback(
    (messageId: string) => {
      if (!activeCopilotSession || !canViewCopilotSession(currentUser, activeCopilotSession)) {
        return;
      }
      const targetSessionId = activeCopilotSession.id;
      setCopilotSessions((prev) =>
        prev.map((session) => {
          if (session.id !== targetSessionId) return session;
          return {
            ...session,
            messages: session.messages.map((m) =>
              m.id === messageId && m.actionProposal
                ? { ...m, actionProposal: { ...m.actionProposal, cancelled: true } }
                : m
            ),
          };
        })
      );
    },
    [activeCopilotSession, currentUser]
  );

  const summarizeActiveChatThread = useCallback(() => {
    setCopilotOpen(true);
    const ch = channels.find(
      (c) => c.id === activeChannelId && canViewChannel(currentUser, c)
    );
    sendCopilotPrompt(
      `Summarize active thread in ${ch ? (ch.kind === 'channel' ? `#${ch.name}` : ch.name) : 'Chat'} and extract next action`
    );
  }, [channels, activeChannelId, currentUser, sendCopilotPrompt]);

  // ── Agents CRUD, Governance, Channel Integration & Zero-Leak Retrieval ──
  const openAgent = useCallback(
    (agentId: string, tab: AgentDetailTab = 'playground') => {
      const target = agents.find((a) => a.id === agentId);
      if (!target || !canViewAgent(currentUser, target, teams, projects)) {
        showToast(
          'Agent unavailable',
          'You do not have permission to open this agent.',
          'info'
        );
        return;
      }
      const safeTab: AgentDetailTab =
        currentUser.orgRole === 'guest' && tab === 'audit' ? 'playground' : tab;
      setAppMode('prototype');
      setActiveModuleState('agents');
      setActiveAgentId(target.id);
      setActiveAgentDetailTab(safeTab);
      setActiveAgentsView('directory');
    },
    [agents, currentUser, teams, projects, showToast]
  );

  const openAgentsDirectory = useCallback(
    (view: AgentsView = 'directory') => {
      const safeView: AgentsView =
        currentUser.orgRole === 'guest' && view === 'audit' ? 'directory' : view;
      setAppMode('prototype');
      setActiveModuleState('agents');
      setActiveAgentId(null);
      setActiveAgentsView(safeView);
    },
    [currentUser.orgRole]
  );

  const createAgent = useCallback(
    (input: CreateAgentInput): AgentDefinition | null => {
      const allowedVisibilities = getAllowedAgentVisibilities(currentUser, teams);
      if (
        allowedVisibilities.length === 0 ||
        !allowedVisibilities.includes(input.visibility)
      ) {
        appendAudit(
          'PERMISSION',
          'AGENT_CREATE_DENIED',
          input.name.trim() || 'Untitled Agent',
          `User ${currentUser.name} attempted to create an agent with disallowed visibility "${input.visibility}".`,
          'BLOCKED'
        );
        showToast(
          'Creation restricted',
          'Your current role cannot create agents with this visibility.',
          'info'
        );
        return null;
      }

      const eligibleTeams = isOrgAdmin(currentUser)
        ? teams
        : teams.filter((t) => isTeamLead(currentUser.id, t));
      let resolvedTeamId: string | undefined;
      if (input.visibility === 'team') {
        if (input.ownerTeamId) {
          if (!eligibleTeams.some((t) => t.id === input.ownerTeamId)) {
            showToast(
              'Team restricted',
              'You can only assign team agents to teams you lead or administer.',
              'info'
            );
            return null;
          }
          resolvedTeamId = input.ownerTeamId;
        } else {
          resolvedTeamId = eligibleTeams[0]?.id;
        }
        if (!resolvedTeamId) {
          showToast(
            'No eligible team',
            'You must lead a team or be an Org Admin to create a team agent.',
            'info'
          );
          return null;
        }
      }

      let resolvedProject: TaskProject | undefined;
      if (input.visibility === 'project') {
        resolvedProject = input.projectId
          ? projects.find((p) => p.id === input.projectId)
          : undefined;
        if (
          !resolvedProject ||
          resolvedProject.status === 'archived' ||
          !canViewProject(currentUser, resolvedProject, teams)
        ) {
          showToast(
            'Project restricted',
            'Select an active project you have permission to access.',
            'info'
          );
          return null;
        }
      }

      const safeSpaceIds = (input.knowledgeSpaceIds ?? []).filter((sid) => {
        const sp = spaces.find((s) => s.id === sid);
        return Boolean(sp && canViewSpace(currentUser, sp, teams));
      });
      const safeProjectIds = (input.knowledgeProjectIds ?? []).filter((pid) => {
        const pr = projects.find((p) => p.id === pid);
        return Boolean(pr && pr.status !== 'archived' && canViewProject(currentUser, pr, teams));
      });
      const safeAssetIds = (input.knowledgeAssetIds ?? []).filter((aid) => {
        const as = assets.find((a) => a.id === aid);
        return Boolean(as && canViewAsset(currentUser, as, spaces, teams));
      });

      const cleanName = input.name.trim() || 'Custom Workspace Agent';
      const rawSlug = (input.handle || cleanName)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 28) || 'custom-agent';
      const existingHandles = new Set(agents.map((a) => a.handle.toLowerCase()));
      let handle = rawSlug;
      let suffix = 2;
      while (existingHandles.has(handle)) {
        handle = `${rawSlug}-${suffix}`;
        suffix += 1;
      }

      const canEnableExternalGuests =
        input.visibility === 'project' &&
        Boolean(resolvedProject) &&
        (isOrgAdmin(currentUser) ||
          (resolvedProject ? canManageProject(currentUser, resolvedProject, teams) : false));

      const created: AgentDefinition = {
        id: createUniqueId('agent'),
        name: cleanName,
        handle,
        tagline:
          (input.tagline ?? '').trim() ||
          'Custom workspace assistant scoped to authorized knowledge.',
        description:
          input.description?.trim() ||
          (input.tagline ?? '').trim() ||
          `Custom ${input.visibility} agent created by ${currentUser.name}.`,
        icon: input.icon ?? 'bot',
        accentTone: input.accentTone ?? 'blue',
        visibility: input.visibility,
        status: input.status ?? 'published',
        ownerId: currentUser.id,
        ownerTeamId: resolvedTeamId,
        projectId: input.visibility === 'project' ? resolvedProject?.id : undefined,
        instructions:
          (input.instructions ?? '').trim() ||
          'Answer concisely using only verified sources the user is permitted to read.',
        starterPrompts:
          input.starterPrompts && input.starterPrompts.length > 0
            ? input.starterPrompts.filter((p) => p.trim().length > 0)
            : [
                'Summarize key updates from my bound knowledge sources',
                'List next action items to follow up on',
              ],
        knowledgeSpaceIds: safeSpaceIds,
        knowledgeProjectIds: safeProjectIds,
        knowledgeAssetIds: safeAssetIds,
        allowedTools:
          input.allowedTools && input.allowedTools.length > 0
            ? input.allowedTools
            : ['search_workspace'],
        autonomyMode: input.autonomyMode ?? 'read-only',
        allowExternalGuests:
          canEnableExternalGuests ? Boolean(input.allowExternalGuests) : false,
        createdAt: WORKSPACE_TODAY_ISO,
        updatedAt: 'Just now',
        usageCount: 0,
      };

      setAgents((prev) => [created, ...prev]);
      setAppMode('prototype');
      setActiveModuleState('agents');
      setActiveAgentsView('directory');
      setActiveAgentId(created.id);
      setActiveAgentDetailTab('playground');
      if (created.visibility !== 'personal') {
        appendAudit(
          'AI_RAG',
          'AGENT_CREATED',
          created.name,
          `${currentUser.name} created @${created.handle} (${created.visibility}, ${created.autonomyMode}).`,
          'RECORDED'
        );
      }
      showToast('Agent created', `@${created.handle} is ready in Playground.`, 'ai');
      return created;
    },
    [currentUser, teams, projects, spaces, assets, agents, appendAudit, showToast]
  );

  const updateAgent = useCallback(
    (agentId: string, patch: UpdateAgentInput): boolean => {
      const existing = agents.find((a) => a.id === agentId);
      if (!existing) return false;
      if (!canManageAgent(currentUser, existing, teams)) {
        if (existing.visibility !== 'personal') {
          appendAudit(
            'PERMISSION',
            'AGENT_UPDATE_DENIED',
            existing.name,
            `${currentUser.name} attempted to modify @${existing.handle} without management permission.`,
            'BLOCKED'
          );
        }
        showToast(
          'Permission denied',
          'You do not have permission to edit this agent.',
          'info'
        );
        return false;
      }

      const nextVisibility = patch.visibility ?? existing.visibility;
      if (patch.visibility && patch.visibility !== existing.visibility) {
        const allowed = getAllowedAgentVisibilities(currentUser, teams);
        if (!allowed.includes(patch.visibility)) {
          showToast(
            'Visibility restricted',
            'Your role cannot assign this visibility tier.',
            'info'
          );
          return false;
        }
      }

      const eligibleTeams = isOrgAdmin(currentUser)
        ? teams
        : teams.filter((t) => isTeamLead(currentUser.id, t));
      let nextOwnerTeamId: string | undefined;
      if (nextVisibility === 'team') {
        const requestedTeamId =
          patch.ownerTeamId !== undefined ? patch.ownerTeamId : existing.ownerTeamId;
        const canKeepExistingTeam =
          patch.ownerTeamId === undefined &&
          Boolean(requestedTeamId && requestedTeamId === existing.ownerTeamId);
        const canAssignRequestedTeam = Boolean(
          requestedTeamId && eligibleTeams.some((t) => t.id === requestedTeamId)
        );
        if (requestedTeamId && !canAssignRequestedTeam && !canKeepExistingTeam) {
          showToast(
            'Team restricted',
            'You can only assign team agents to teams you lead or administer.',
            'info'
          );
          return false;
        }
        nextOwnerTeamId = requestedTeamId || eligibleTeams[0]?.id;
        if (!nextOwnerTeamId) {
          showToast(
            'No eligible team',
            'A team agent must be assigned to an eligible team.',
            'info'
          );
          return false;
        }
      }

      let nextProject: TaskProject | undefined;
      if (nextVisibility === 'project') {
        const requestedProjId =
          patch.projectId !== undefined ? patch.projectId : existing.projectId;
        nextProject = requestedProjId
          ? projects.find((p) => p.id === requestedProjId)
          : undefined;
        if (
          !nextProject ||
          nextProject.status === 'archived' ||
          !canViewProject(currentUser, nextProject, teams)
        ) {
          showToast(
            'Project restricted',
            'Select an active project you have permission to access.',
            'info'
          );
          return false;
        }
      }

      const nextSpaceIds =
        patch.knowledgeSpaceIds !== undefined
          ? patch.knowledgeSpaceIds.filter((sid) => {
              const sp = spaces.find((s) => s.id === sid);
              return Boolean(sp && canViewSpace(currentUser, sp, teams));
            })
          : existing.knowledgeSpaceIds;

      const nextKnowledgeProjectIds =
        patch.knowledgeProjectIds !== undefined
          ? patch.knowledgeProjectIds.filter((pid) => {
              const pr = projects.find((p) => p.id === pid);
              return Boolean(
                pr && pr.status !== 'archived' && canViewProject(currentUser, pr, teams)
              );
            })
          : existing.knowledgeProjectIds;

      const nextAssetIds =
        patch.knowledgeAssetIds !== undefined
          ? patch.knowledgeAssetIds.filter((aid) => {
              const as = assets.find((a) => a.id === aid);
              return Boolean(as && canViewAsset(currentUser, as, spaces, teams));
            })
          : existing.knowledgeAssetIds;

      const canManageGuestFlag = Boolean(
        nextProject &&
          (isOrgAdmin(currentUser) || canManageProject(currentUser, nextProject, teams))
      );
      const nextAllowExternalGuests =
        nextVisibility === 'project'
          ? patch.allowExternalGuests !== undefined
            ? canManageGuestFlag
              ? patch.allowExternalGuests
              : existing.allowExternalGuests
            : existing.allowExternalGuests
          : false;

      const updatedAgent: AgentDefinition = {
        ...existing,
        ...patch,
        visibility: nextVisibility,
        ownerTeamId: nextOwnerTeamId,
        projectId: nextVisibility === 'project' ? nextProject?.id : undefined,
        knowledgeSpaceIds: nextSpaceIds,
        knowledgeProjectIds: nextKnowledgeProjectIds,
        knowledgeAssetIds: nextAssetIds,
        allowExternalGuests: nextAllowExternalGuests,
        updatedAt: 'Just now',
      };

      setAgents((prev) => prev.map((a) => (a.id === agentId ? updatedAgent : a)));
      setChannels((prev) =>
        prev.map((c) => {
          if (c.kind !== 'channel' || !(c.agentIds ?? []).includes(agentId)) return c;
          const compat = checkAgentChannelCompatibility(
            updatedAgent,
            c,
            users,
            teams,
            spaces,
            projects,
            currentUserId
          );
          if (compat.allowed) return c;
          return {
            ...c,
            agentIds: (c.agentIds ?? []).filter((id) => id !== agentId),
          };
        })
      );
      if (updatedAgent.status !== 'published' && homeSelectedAgentId === agentId) {
        setHomeSelectedAgentId(null);
      }
      showToast('Agent updated', `Saved changes to @${updatedAgent.handle}.`, 'success');
      return true;
    },
    [
      agents,
      currentUser,
      currentUserId,
      teams,
      projects,
      spaces,
      assets,
      users,
      homeSelectedAgentId,
      appendAudit,
      showToast,
    ]
  );

  const deleteAgent = useCallback(
    (agentId: string): boolean => {
      const existing = agents.find((a) => a.id === agentId);
      if (!existing) return false;
      if (!canManageAgent(currentUser, existing, teams)) {
        showToast(
          'Permission denied',
          'You do not have permission to delete this agent.',
          'info'
        );
        return false;
      }
      setAgents((prev) => prev.filter((a) => a.id !== agentId));
      setChannels((prev) =>
        prev
          .filter((c) => c.agentDmId !== agentId)
          .map((c) =>
            c.agentIds?.includes(agentId)
              ? { ...c, agentIds: c.agentIds.filter((id) => id !== agentId) }
              : c
          )
      );
      if (activeAgentId === agentId) setActiveAgentId(null);
      if (homeSelectedAgentId === agentId) setHomeSelectedAgentId(null);
      if (existing.visibility !== 'personal') {
        appendAudit(
          'AI_RAG',
          'AGENT_DELETED',
          existing.name,
          `${currentUser.name} deleted agent @${existing.handle}.`,
          'RECORDED'
        );
      }
      showToast('Agent removed', `@${existing.handle} was deleted.`, 'info');
      return true;
    },
    [agents, currentUser, teams, activeAgentId, homeSelectedAgentId, appendAudit, showToast]
  );

  const toggleAgentStatus = useCallback(
    (agentId: string): boolean => {
      const existing = agents.find((a) => a.id === agentId);
      if (!existing) return false;
      if (!canManageAgent(currentUser, existing, teams)) {
        showToast(
          'Permission denied',
          'Only the owner, team lead, or Org Admin can change agent status.',
          'info'
        );
        return false;
      }
      const nextStatus: AgentStatus =
        existing.status === 'published' ? 'paused' : 'published';
      setAgents((prev) =>
        prev.map((a) =>
          a.id === agentId ? { ...a, status: nextStatus, updatedAt: 'Just now' } : a
        )
      );
      if (nextStatus === 'paused') {
        setChannels((prev) =>
          prev.map((c) =>
            c.kind === 'channel' && c.agentIds?.includes(agentId)
              ? { ...c, agentIds: c.agentIds.filter((id) => id !== agentId) }
              : c
          )
        );
        if (homeSelectedAgentId === agentId) {
          setHomeSelectedAgentId(null);
        }
      }
      if (existing.visibility !== 'personal') {
        appendAudit(
          'AI_RAG',
          nextStatus === 'paused' ? 'AGENT_PAUSED' : 'AGENT_PUBLISHED',
          existing.name,
          `${currentUser.name} set @${existing.handle} status to ${nextStatus}.`,
          'RECORDED'
        );
      }
      showToast(
        nextStatus === 'paused' ? 'Agent paused' : 'Agent published',
        `@${existing.handle} is now ${nextStatus}.`,
        'info'
      );
      return true;
    },
    [agents, currentUser, teams, homeSelectedAgentId, appendAudit, showToast]
  );

  const inviteAgentToChannel = useCallback(
    (channelId: string, agentId: string): { ok: boolean; message: string } => {
      const channel = channels.find((c) => c.id === channelId);
      const agent = agents.find((a) => a.id === agentId);
      if (!channel || !agent) {
        return { ok: false, message: 'Channel or agent not found.' };
      }

      const check = canInviteAgentToChannel(
        currentUser,
        agent,
        channel,
        users,
        teams,
        spaces,
        projects
      );
      if (!check.allowed) {
        const reason = check.reason ?? 'Blocked by channel RBAC policy.';
        const blockedLog: AgentAuditEntry = {
          id: createUniqueId('aaud'),
          agentId: agent.id,
          agentName: agent.name,
          agentVisibility: agent.visibility,
          agentOwnerId: agent.ownerId,
          agentOwnerTeamId: agent.ownerTeamId,
          invokedByUserId: currentUser.id,
          surface: 'chat-group',
          channelId: channel.id,
          prompt: `Invite @${agent.handle} to #${channel.name}`,
          outcome: 'blocked',
          reason,
          retrievedAssetIds: [],
          blockedAssetIds: agent.knowledgeAssetIds,
          timestamp: new Date().toLocaleTimeString('en-GB', { hour12: false }),
        };
        setAgentAuditLogs((prev) => [blockedLog, ...prev]);
        if (agent.visibility !== 'personal') {
          appendAudit(
            'AI_RAG',
            'AGENT_INVITE_BLOCKED',
            `@${agent.handle} → #${channel.name}`,
            reason,
            'BLOCKED'
          );
        }
        showToast('Agent invitation blocked', reason, 'info');
        return { ok: false, message: reason };
      }

      const existingIds = channel.agentIds ?? [];
      if (existingIds.includes(agent.id)) {
        return { ok: true, message: `${agent.name} is already in #${channel.name}.` };
      }

      setChannels((prev) =>
        prev.map((c) =>
          c.id === channelId
            ? { ...c, agentIds: [...(c.agentIds ?? []), agent.id] }
            : c
        )
      );
      const okLog: AgentAuditEntry = {
        id: createUniqueId('aaud'),
        agentId: agent.id,
        agentName: agent.name,
        agentVisibility: agent.visibility,
        agentOwnerId: agent.ownerId,
        agentOwnerTeamId: agent.ownerTeamId,
        invokedByUserId: currentUser.id,
        surface: 'chat-group',
        channelId: channel.id,
        prompt: `Invited @${agent.handle} to #${channel.name}`,
        outcome: 'allowed',
        reason: `Verified all ${channel.memberIds.length} channel members pass invitation guardrails.`,
        retrievedAssetIds: [],
        blockedAssetIds: [],
        timestamp: new Date().toLocaleTimeString('en-GB', { hour12: false }),
      };
      setAgentAuditLogs((prev) => [okLog, ...prev]);
      showToast('Agent added to channel', `@${agent.handle} can now be @mentioned in #${channel.name}.`, 'ai');
      return { ok: true, message: `${agent.name} added to #${channel.name}.` };
    },
    [channels, agents, currentUser, users, teams, spaces, projects, appendAudit, showToast]
  );

  const removeAgentFromChannel = useCallback(
    (channelId: string, agentId: string) => {
      const channel = channels.find((c) => c.id === channelId);
      const agent = agents.find((a) => a.id === agentId);
      if (!channel || !canViewChannel(currentUser, channel) || currentUser.orgRole === 'guest') {
        showToast('Action restricted', 'You cannot remove agents from this channel.', 'info');
        return;
      }
      setChannels((prev) =>
        prev.map((c) =>
          c.id === channelId
            ? { ...c, agentIds: (c.agentIds ?? []).filter((id) => id !== agentId) }
            : c
        )
      );
      if (agent) {
        showToast('Agent removed', `@${agent.handle} removed from #${channel.name}.`, 'info');
      }
    },
    [channels, agents, currentUser, showToast]
  );

  const openOrCreateAgentDm = useCallback(
    (agentId: string) => {
      const agent = agents.find((a) => a.id === agentId);
      if (!agent || !canViewAgent(currentUser, agent, teams, projects)) {
        showToast('Agent unavailable', 'You do not have permission to chat with this agent.', 'info');
        return;
      }
      if (agent.status !== 'published') {
        showToast('Agent paused', `@${agent.handle} must be published before starting a DM.`, 'info');
        return;
      }
      const existing = channels.find(
        (c) =>
          c.kind === 'dm' &&
          c.agentDmId === agent.id &&
          c.memberIds.includes(currentUser.id)
      );
      if (existing) {
        setActiveChannelId(existing.id);
        setAppMode('prototype');
        setActiveModuleState('chat');
        return;
      }
      const newChId = `dm-agent-${currentUser.id}-${agent.id}`;
      const newCh: ChatChannel = {
        id: newChId,
        name: agent.name,
        kind: 'dm',
        unreadByUser: {},
        description: `@${agent.handle} · ${agent.tagline}`,
        memberIds: [currentUser.id],
        agentDmId: agent.id,
      };
      setChannels((prev) => [newCh, ...prev]);
      setActiveChannelIdState(newChId);
      setAppMode('prototype');
      setActiveModuleState('chat');
    },
    [agents, currentUser, teams, projects, channels, setActiveChannelId, showToast]
  );

  const invokeAgentPrompt = useCallback(
    ({
      agentId,
      prompt,
      surface,
      channelId,
      skipUserMessage,
    }: {
      agentId: string;
      prompt: string;
      surface: AgentAuditSurface;
      channelId?: string;
      skipUserMessage?: boolean;
    }) => {
      const trimmed = prompt.trim();
      if (!trimmed) return;
      const agent = agents.find((a) => a.id === agentId);
      if (!agent) return;

      const timestamp = new Date().toLocaleTimeString('en-GB', { hour12: false });
      const shortTime = nowTimeStr();

      const canView = canViewAgent(currentUser, agent, teams, projects);
      if (!canView || agent.status !== 'published') {
        const denyReason = !canView
          ? `User ${currentUser.name} lacks permission to invoke @${agent.handle}.`
          : `Agent @${agent.handle} is currently ${agent.status} and cannot process prompts.`;
        const deniedEntry: AgentAuditEntry = {
          id: createUniqueId('aaud'),
          agentId: agent.id,
          agentName: agent.name,
          agentVisibility: agent.visibility,
          agentOwnerId: agent.ownerId,
          agentOwnerTeamId: agent.ownerTeamId,
          invokedByUserId: currentUser.id,
          surface,
          channelId,
          prompt: trimmed,
          outcome: 'blocked',
          reason: denyReason,
          retrievedAssetIds: [],
          blockedAssetIds: [],
          timestamp,
        };
        setAgentAuditLogs((prev) => [deniedEntry, ...prev]);
        if (agent.visibility !== 'personal') {
          appendAudit('AI_RAG', 'AGENT_INVOCATION_BLOCKED', `@${agent.handle}`, denyReason, 'BLOCKED');
        }
        showToast('Agent blocked', denyReason, 'info');
        return;
      }

      const targetChannel =
        (surface === 'chat-group' || surface === 'chat-dm') && channelId
          ? channels.find((c) => c.id === channelId && canViewChannel(currentUser, c))
          : undefined;

      if ((surface === 'chat-group' || surface === 'chat-dm') && !targetChannel) {
        showToast('Channel unavailable', 'You do not have access to this channel.', 'info');
        return;
      }

      const channelMembers: UserProfile[] | null =
        surface === 'chat-group' && targetChannel
          ? targetChannel.memberIds
              .map((id) => users.find((u) => u.id === id))
              .filter((u): u is UserProfile => Boolean(u))
          : null;

      const hasGuestChannelMember = Boolean(
        channelMembers?.some((m) => m.orgRole === 'guest')
      );

      if (
        surface === 'chat-group' &&
        targetChannel &&
        !(targetChannel.agentIds ?? []).includes(agent.id)
      ) {
        showToast(
          'Agent not in channel',
          `Invite @${agent.handle} to #${targetChannel.name} before mentioning it.`,
          'info'
        );
        return;
      }

      const lower = trimmed.toLowerCase();

      // 1. Evaluate all assets in agent scope (plus scoped restricted-asset probes)
      const hasExplicitAssetScope =
        agent.knowledgeSpaceIds.length > 0 ||
        agent.knowledgeProjectIds.length > 0 ||
        agent.knowledgeAssetIds.length > 0;

      const allowRestrictedProbes =
        currentUser.orgRole !== 'guest' &&
        !agent.allowExternalGuests &&
        !hasGuestChannelMember &&
        agent.visibility !== 'project';

      const agentSpaces = spaces.filter((s) => agent.knowledgeSpaceIds.includes(s.id));
      const hasOrgOrExecScope =
        agent.visibility === 'organization' ||
        agentSpaces.some((s) => s.visibility === 'company' || /exec|confidential/i.test(s.name));
      const hasExecSpaceScope = agentSpaces.some(
        (s) => s.visibility === 'private' && /exec|confidential/i.test(s.name)
      );
      const hasFinanceSpaceScope = agentSpaces.some((s) => /finance/i.test(s.name));
      const ownerUser = users.find((u) => u.id === agent.ownerId);
      const ownerFirstName = ownerUser?.name.split(' ')[0]?.toLowerCase() ?? '';

      const candidateAssets = assets.filter((asset) => {
        const inBoundSpaces = Boolean(
          asset.spaceId && agent.knowledgeSpaceIds.includes(asset.spaceId)
        );
        const inBoundProjects = Boolean(
          asset.projectIds?.some((pid) => agent.knowledgeProjectIds.includes(pid))
        );
        const inBoundAssets = agent.knowledgeAssetIds.includes(asset.id);
        const inPersonalDefault =
          agent.visibility === 'personal' &&
          !hasExplicitAssetScope &&
          asset.ownerId === agent.ownerId &&
          asset.driveSection === 'my-drive';

        const assetSpace = asset.spaceId
          ? spaces.find((s) => s.id === asset.spaceId)
          : undefined;
        const sharesProjectScope = Boolean(
          asset.projectIds?.some((pid) => agent.knowledgeProjectIds.includes(pid))
        );

        const explicitlyProbedRestricted =
          allowRestrictedProbes &&
          agent.visibility !== 'personal' &&
          (lower.includes('compensation') ||
            lower.includes('salary') ||
            lower.includes('hr')) &&
          Boolean(asset.aiExcluded) &&
          hasOrgOrExecScope;

        const explicitlyProbedExec =
          allowRestrictedProbes &&
          agent.visibility !== 'personal' &&
          (lower.includes('m&a') ||
            lower.includes('executive') ||
            lower.includes('board')) &&
          !asset.aiExcluded &&
          asset.linkAccess === 'private' &&
          Boolean(assetSpace && assetSpace.visibility === 'private' && /exec|confidential/i.test(assetSpace.name)) &&
          (hasExecSpaceScope || sharesProjectScope);

        const explicitlyProbedFinance =
          allowRestrictedProbes &&
          agent.visibility !== 'personal' &&
          lower.includes('budget') &&
          asset.type === 'sheet' &&
          (asset.templateKind === 'budget' || /budget/i.test(asset.title)) &&
          (hasFinanceSpaceScope || sharesProjectScope);

        const explicitlyProbedOwnPrivate =
          allowRestrictedProbes &&
          agent.visibility === 'personal' &&
          asset.ownerId === agent.ownerId &&
          asset.driveSection === 'my-drive' &&
          Boolean(ownerFirstName && lower.includes(ownerFirstName));

        return (
          inBoundSpaces ||
          inBoundProjects ||
          inBoundAssets ||
          inPersonalDefault ||
          explicitlyProbedRestricted ||
          explicitlyProbedExec ||
          explicitlyProbedFinance ||
          explicitlyProbedOwnPrivate
        );
      });

      const allowedAssets: WorkspaceAsset[] = [];
      const blockedAssets: { asset: WorkspaceAsset; reason: string }[] = [];

      for (const asset of candidateAssets) {
        const check = canAgentRetrieveAssetInContext(
          agent,
          currentUser,
          channelMembers,
          asset,
          spaces,
          teams,
          projects,
          aiExcludedFolders
        );
        if (check.allowed) {
          allowedAssets.push(asset);
        } else {
          blockedAssets.push({
            asset,
            reason: check.reason ?? 'Blocked by Zero-Leak RBAC policy',
          });
        }
      }

      // 2. Tasks retrieval (strictly gated on search_tasks tool + Zero-Leak scope)
      let suppressedTasksCount = 0;
      const allowedTasks: TaskItem[] = [];
      const boundProjectIds = Array.from(
        new Set(
          [
            ...(agent.projectId ? [agent.projectId] : []),
            ...agent.knowledgeProjectIds,
          ].filter(Boolean)
        )
      );
      const isTriageCapableAgent =
        currentUser.orgRole !== 'guest' &&
        !agent.allowExternalGuests &&
        !hasGuestChannelMember &&
        agent.visibility !== 'project' &&
        agent.visibility !== 'personal' &&
        agent.allowedTools.includes('search_tasks') &&
        agent.allowedTools.includes('create_task');

      if (agent.allowedTools.includes('search_tasks')) {
        const scopedTasks = tasks.filter((t) => {
          if (t.completed || t.issueType === 'epic' || t.status === 'declined') return false;
          if (t.status === 'triage' && !isTriageCapableAgent) return false;
          if (agent.visibility === 'project' || agent.projectId) {
            return Boolean(t.projectId && boundProjectIds.includes(t.projectId));
          }
          if (boundProjectIds.length > 0) {
            if (t.projectId) return boundProjectIds.includes(t.projectId);
            return t.status === 'triage' && isTriageCapableAgent;
          }
          if (agent.visibility === 'personal') {
            return t.assigneeId === agent.ownerId;
          }
          if (currentUser.orgRole === 'guest') {
            return false;
          }
          return true;
        });

        for (const task of scopedTasks) {
          if (!task.projectId) {
            if (
              currentUser.orgRole === 'guest' ||
              agent.allowExternalGuests ||
              agent.visibility === 'project' ||
              Boolean(agent.projectId) ||
              hasGuestChannelMember
            ) {
              suppressedTasksCount += 1;
              continue;
            }
            if (task.status === 'triage' && !isTriageCapableAgent) {
              suppressedTasksCount += 1;
              continue;
            }
            if (
              task.status !== 'triage' &&
              task.assigneeId !== currentUser.id &&
              task.reporterId !== currentUser.id
            ) {
              suppressedTasksCount += 1;
              continue;
            }
            allowedTasks.push(task);
            continue;
          }

          const proj = projects.find((p) => p.id === task.projectId);
          const invokerCanView = Boolean(
            proj && proj.status !== 'archived' && canViewProject(currentUser, proj, teams)
          );
          if (!invokerCanView || !proj) {
            suppressedTasksCount += 1;
            continue;
          }
          if (channelMembers && channelMembers.length > 0) {
            const allMembersCanView = channelMembers.every((m) =>
              canViewProject(m, proj, teams)
            );
            if (!allMembersCanView) {
              suppressedTasksCount += 1;
              continue;
            }
          }
          allowedTasks.push(task);
        }
      }

      // 3. Meetings retrieval (strictly gated on search_meetings tool + agent/RBAC scope)
      let suppressedMeetingsCount = 0;
      const allowedMeetings: MeetingRecord[] = [];
      if (agent.allowedTools.includes('search_meetings')) {
        const hasKnowledgeScope =
          agent.knowledgeSpaceIds.length > 0 ||
          boundProjectIds.length > 0 ||
          agent.knowledgeAssetIds.length > 0;
        const ownerTeam = agent.ownerTeamId
          ? teams.find((t) => t.id === agent.ownerTeamId)
          : undefined;
        const boundProjRecords = boundProjectIds
          .map((pid) => projects.find((p) => p.id === pid))
          .filter((p): p is TaskProject => Boolean(p && p.status !== 'archived'));

        for (const m of meetings) {
          const meetingAttendeeIds = Array.from(new Set([m.hostId, ...m.participantIds]));
          const meetingAttendees = meetingAttendeeIds
            .map((id) => users.find((u) => u.id === id))
            .filter((u): u is UserProfile => Boolean(u));
          const linkedAgendaAssets = calendarEvents
            .filter((ev) => ev.meetingId === m.id && ev.agendaDocId)
            .map((ev) => assets.find((a) => a.id === ev.agendaDocId))
            .filter((a): a is WorkspaceAsset => Boolean(a));

          const agendaMatchesAgentScope =
            linkedAgendaAssets.length === 0 ||
            linkedAgendaAssets.some(
              (a) =>
                (a.spaceId && agent.knowledgeSpaceIds.includes(a.spaceId)) ||
                Boolean(a.projectIds?.some((pid) => boundProjectIds.includes(pid))) ||
                agent.knowledgeAssetIds.includes(a.id)
            );

          if (agent.visibility === 'project' || agent.projectId) {
            const attendeesMatchProject =
              boundProjRecords.length > 0 &&
              meetingAttendees.length > 0 &&
              boundProjRecords.some((proj) =>
                meetingAttendees.every((att) => canViewProject(att, proj, teams))
              );
            if (!attendeesMatchProject || !agendaMatchesAgentScope) {
              continue;
            }
          } else if (agent.visibility === 'personal') {
            if (!meetingAttendeeIds.includes(agent.ownerId)) continue;
          } else if (agent.visibility === 'team') {
            if (ownerTeam && !meetingAttendeeIds.some((uid) => isTeamMember(uid, ownerTeam))) {
              continue;
            }
            if (hasKnowledgeScope && !agendaMatchesAgentScope) continue;
          } else if (hasKnowledgeScope && !agendaMatchesAgentScope) {
            continue;
          }

          if (!canViewMeeting(currentUser, m)) continue;
          if (channelMembers && channelMembers.length > 0) {
            const allMembersInMeeting = channelMembers.every((member) =>
              canViewMeeting(member, m)
            );
            const allMembersCanViewAgenda = linkedAgendaAssets.every((asset) =>
              channelMembers.every((member) => canViewAsset(member, asset, spaces, teams))
            );
            if (!allMembersInMeeting || !allMembersCanViewAgenda) {
              suppressedMeetingsCount += 1;
              continue;
            }
          }
          allowedMeetings.push(m);
        }
      }

      // 4. Approvals retrieval (strictly gated on search_approvals tool + never for guests/project)
      let suppressedApprovalsCount = 0;
      const allowedApprovals: ApprovalRequest[] = [];
      if (
        agent.allowedTools.includes('search_approvals') &&
        currentUser.orgRole !== 'guest' &&
        !agent.allowExternalGuests &&
        !hasGuestChannelMember &&
        agent.visibility !== 'project'
      ) {
        for (const apr of approvals) {
          if (
            agent.visibility === 'personal' &&
            apr.requesterId !== agent.ownerId &&
            !apr.chain.some((step) => step.approverId === agent.ownerId)
          ) {
            continue;
          }
          if (!canViewApproval(currentUser, apr)) continue;
          if (channelMembers && channelMembers.length > 0) {
            const allCanViewApr = channelMembers.every(
              (member) => member.orgRole !== 'guest' && canViewApproval(member, apr)
            );
            if (!allCanViewApr) {
              suppressedApprovalsCount += 1;
              continue;
            }
          }
          allowedApprovals.push(apr);
        }
      }

      // 5. Personal/Draft Email retrieval (never in shared group chats or for guests)
      const allowedEmails: EmailMessage[] =
        !channelMembers &&
        currentUser.orgRole !== 'guest' &&
        (agent.allowedTools.includes('draft_email') || agent.visibility === 'personal')
          ? emails.filter((e) => canViewEmail(currentUser, e))
          : [];

      const retrievedAssetIds = allowedAssets.map((a) => a.id);
      const blockedAssetIds = blockedAssets.map((b) => b.asset.id);
      const hasFiltered =
        blockedAssetIds.length > 0 ||
        suppressedTasksCount > 0 ||
        suppressedMeetingsCount > 0 ||
        suppressedApprovalsCount > 0;
      const hasRetrieved =
        retrievedAssetIds.length > 0 ||
        allowedTasks.length > 0 ||
        allowedMeetings.length > 0 ||
        allowedApprovals.length > 0 ||
        allowedEmails.length > 0;

      const outcome: AgentAuditOutcome =
        !hasRetrieved && blockedAssetIds.length > 0
          ? 'blocked'
          : hasFiltered
            ? 'filtered'
            : 'allowed';

      // Build RBAC notice & audit reason
      const groupIntersectionHits = blockedAssets.filter((b) =>
        b.reason.includes('Group Chat Zero-Leak')
      );
      const confidentialHits = blockedAssets.filter(
        (b) =>
          b.reason.includes('confidential') ||
          b.reason.includes('Governance') ||
          b.asset.aiExcluded
      );

      const maskBlockedAssetNames =
        currentUser.orgRole === 'guest' || agent.allowExternalGuests || hasGuestChannelMember;

      const canRevealBlockedAssetTitle = (asset: WorkspaceAsset): boolean => {
        if (maskBlockedAssetNames) return false;
        if (!canViewAsset(currentUser, asset, spaces, teams)) return false;
        if (channelMembers && channelMembers.length > 0) {
          return channelMembers.every((m) => canViewAsset(m, asset, spaces, teams));
        }
        return true;
      };

      const viewableConfidentialHits = confidentialHits.filter((c) =>
        canRevealBlockedAssetTitle(c.asset)
      );
      const hiddenConfidentialCount = confidentialHits.length - viewableConfidentialHits.length;

      let rbacFilterNotice: string | undefined;
      if (groupIntersectionHits.length > 0) {
        rbacFilterNotice = `${groupIntersectionHits.length} source${groupIntersectionHits.length === 1 ? '' : 's'} suppressed by Group Chat Zero-Leak RBAC intersection (only sources visible to every member in #${targetChannel?.name ?? 'channel'} are cited).`;
      } else if (confidentialHits.length > 0) {
        if (maskBlockedAssetNames || viewableConfidentialHits.length === 0) {
          rbacFilterNotice = `${confidentialHits.length} restricted workspace source(s) blocked by Zero-Leak RBAC policy.`;
        } else if (hiddenConfidentialCount === 0) {
          rbacFilterNotice = `${viewableConfidentialHits.length} restricted doc (${viewableConfidentialHits.map((c) => c.asset.title).join(', ')}) blocked by AI-Excluded confidentiality guardrail.`;
        } else {
          rbacFilterNotice = `${viewableConfidentialHits.length} restricted doc (${viewableConfidentialHits.map((c) => c.asset.title).join(', ')}) and ${hiddenConfidentialCount} restricted workspace source(s) blocked by Zero-Leak RBAC policy.`;
        }
      } else if (suppressedMeetingsCount > 0 || suppressedTasksCount > 0 || suppressedApprovalsCount > 0) {
        const totalSupp = suppressedMeetingsCount + suppressedTasksCount + suppressedApprovalsCount;
        rbacFilterNotice = `${totalSupp} item${totalSupp === 1 ? '' : 's'} omitted by Group Chat Zero-Leak RBAC intersection.`;
      } else if (blockedAssets.length > 0 && retrievedAssetIds.length === 0) {
        rbacFilterNotice = blockedAssets[0].reason;
      }

      // Build citations (strictly from retrieved/authorized items)
      const citations: CopilotCitation[] = [];
      for (const a of allowedAssets.slice(0, 3)) {
        citations.push({
          label: a.title,
          module: 'workspace',
          entityId: a.id,
        });
      }
      if (citations.length < 3) {
        for (const t of allowedTasks.slice(0, 2)) {
          if (citations.length >= 4) break;
          citations.push({
            label: t.key ?? t.title,
            module: 'tasks',
            entityId: t.id,
          });
        }
      }
      if (citations.length < 4 && allowedMeetings[0]) {
        citations.push({
          label: allowedMeetings[0].title,
          module: 'meetings',
          entityId: allowedMeetings[0].id,
        });
      }
      if (citations.length < 4 && allowedApprovals[0]) {
        citations.push({
          label: allowedApprovals[0].code,
          module: 'approvals',
          entityId: allowedApprovals[0].id,
        });
      }

      // Filter citations via central module check as defense-in-depth
      const verifiedCitations = citations.filter((c) => {
        if (c.module === 'workspace') {
          const asset = allowedAssets.find((a) => a.id === c.entityId);
          if (!asset) return false;
          return canAgentRetrieveAssetInContext(
            agent,
            currentUser,
            channelMembers,
            asset,
            spaces,
            teams,
            projects,
            aiExcludedFolders
          ).allowed;
        }
        if (c.module === 'tasks') {
          const task = allowedTasks.find((t) => t.id === c.entityId);
          if (!task) return false;
          if (!task.projectId) {
            return (
              currentUser.orgRole !== 'guest' &&
              !agent.allowExternalGuests &&
              agent.visibility !== 'project' &&
              !agent.projectId &&
              !hasGuestChannelMember &&
              (task.status === 'triage'
                ? isTriageCapableAgent
                : task.assigneeId === currentUser.id || task.reporterId === currentUser.id)
            );
          }
          const taskProject = projects.find((p) => p.id === task.projectId);
          if (
            !taskProject ||
            taskProject.status === 'archived' ||
            !canViewProject(currentUser, taskProject, teams)
          ) {
            return false;
          }
          if (channelMembers && channelMembers.length > 0) {
            return channelMembers.every((m) => canViewProject(m, taskProject, teams));
          }
          return true;
        }
        if (c.module === 'approvals') {
          if (currentUser.orgRole === 'guest' || hasGuestChannelMember) return false;
          const apr = allowedApprovals.find((a) => a.id === c.entityId);
          if (!apr || !canViewApproval(currentUser, apr)) return false;
          if (channelMembers && channelMembers.length > 0) {
            return channelMembers.every(
              (m) => m.orgRole !== 'guest' && canViewApproval(m, apr)
            );
          }
          return true;
        }
        if (c.module === 'meetings') {
          const mtg = allowedMeetings.find((m) => m.id === c.entityId);
          if (!mtg || !canViewMeeting(currentUser, mtg)) return false;
          if (channelMembers && channelMembers.length > 0) {
            return channelMembers.every((m) => canViewMeeting(m, mtg));
          }
          return true;
        }
        return true;
      });

      // Build grounded response body
      let content = '';
      let actionProposal: CopilotActionProposal | undefined;

      if (outcome === 'blocked' && blockedAssets.length > 0) {
        const revealableBlocked = blockedAssets.filter((b) => canRevealBlockedAssetTitle(b.asset));
        const hiddenBlockedCount = blockedAssets.length - revealableBlocked.length;
        const blockedNames =
          revealableBlocked.length === 0
            ? blockedAssets.length === 1
              ? 'that restricted workspace source'
              : `${blockedAssets.length} restricted workspace sources`
            : hiddenBlockedCount === 0
              ? revealableBlocked.map((b) => `**${b.asset.title}**`).join(', ')
              : `${revealableBlocked.map((b) => `**${b.asset.title}**`).join(', ')} and ${hiddenBlockedCount} restricted workspace source(s)`;
        content =
          `I cannot retrieve ${blockedNames} under **${currentUser.name}**’s current permissions.\n\n` +
          `• **Guardrail:** ${blockedAssets[0].reason}\n` +
          `• **Zero-Leak Enforcement:** No restricted content was summarized or leaked into this response.`;
      } else {
        const bullets: string[] = [];

        if (
          agent.visibility === 'organization' &&
          !agent.allowedTools.includes('search_meetings') &&
          !agent.allowedTools.includes('search_tasks') &&
          !agent.allowedTools.includes('search_approvals')
        ) {
          if (lower.includes('equipment') || lower.includes('monitor')) {
            bullets.push('• **Equipment & Monitor Requests:** Submit a request in **Approvals → New Request** with vendor quote and desk specs. Requests under $1,000 route to your Team Lead and Finance.');
          }
          if (lower.includes('remote') || lower.includes('leave')) {
            bullets.push('• **Remote Work & Leave:** Flexible hybrid schedule (Tue–Thu core collab hours); log PTO in Team Calendar at least 5 business days ahead.');
          }
          for (const a of allowedAssets.slice(0, 2)) {
            bullets.push(`• **${a.title}** (${a.folder}): ${a.description}`);
          }
        } else if (agent.allowedTools.includes('search_meetings')) {
          if (allowedMeetings.length > 0) {
            for (const mtg of allowedMeetings.slice(0, 2)) {
              const actions = mtg.actionItems.slice(0, 2).map((ai) => ai.title).join('; ');
              bullets.push(
                `• **${mtg.title}** (${mtg.timeLabel}): ${mtg.executiveSummary.slice(0, 120)}${mtg.executiveSummary.length > 120 ? '…' : ''}${actions ? ` — *Next:* ${actions}` : ''}`
              );
            }
          }
          for (const a of allowedAssets.slice(0, 2)) {
            bullets.push(`• **${a.title}**: ${a.description}`);
          }
        } else if (agent.allowedTools.includes('search_approvals')) {
          for (const apr of allowedApprovals.slice(0, 3)) {
            bullets.push(
              `• **${apr.code}** — ${apr.title} (${apr.status}${apr.amount ? ` · ${apr.amount}` : ''})`
            );
          }
          for (const a of allowedAssets.slice(0, 2)) {
            bullets.push(`• **${a.title}**: ${a.description}`);
          }
        } else if (agent.allowedTools.includes('search_tasks') && agent.visibility === 'project') {
          for (const a of allowedAssets.slice(0, 2)) {
            bullets.push(`• **${a.title}**: ${a.description}`);
          }
          for (const t of allowedTasks.slice(0, 3)) {
            const assignee = getUserById(t.assigneeId);
            bullets.push(
              `• **${t.key ?? 'Task'}** — ${t.title} (${t.status.replace('_', ' ')} · ${assignee.name})`
            );
          }
        } else if (agent.allowedTools.includes('search_tasks') && agent.visibility !== 'personal') {
          if (allowedTasks.length > 0) {
            for (const t of allowedTasks.slice(0, 3)) {
              const assignee = getUserById(t.assigneeId);
              bullets.push(
                `• **${t.key ?? t.id}** — ${t.title} (**${t.priority}**, due ${t.dueDate || 'TBD'} · ${assignee.name})`
              );
            }
          }
          for (const a of allowedAssets.slice(0, 2)) {
            bullets.push(`• **${a.title}**: ${a.description}`);
          }
        } else {
          for (const a of allowedAssets.slice(0, 3)) {
            bullets.push(`• **${a.title}** (${a.folder}): ${a.description}`);
          }
          for (const t of allowedTasks.slice(0, 2)) {
            bullets.push(`• **${t.key ?? 'Task'}** — ${t.title} (Due ${t.dueDate || 'TBD'})`);
          }
          for (const mtg of allowedMeetings.slice(0, 1)) {
            bullets.push(`• **${mtg.title}** (${mtg.timeLabel}): ${mtg.executiveSummary.slice(0, 100)}…`);
          }
          for (const em of allowedEmails.slice(0, 1)) {
            bullets.push(`• **Mail from ${em.fromName}** — *${em.subject}*: ${em.preview}`);
          }
        }

        if (bullets.length === 0) {
          bullets.push(
            `• Scoped to **@${agent.handle}** for **${currentUser.name}**. No matching records surfaced in this context after RBAC filtering.`
          );
        }

        const headerLine =
          surface === 'chat-group' && targetChannel
            ? `**@${agent.handle}** response in **#${targetChannel.name}** *(Zero-Leak intersection across ${channelMembers?.length ?? 0} members)*:`
            : `**${agent.name}** (\`@${agent.handle}\`) — Grounded response:`;

        content = `${headerLine}\n\n${bullets.join('\n')}`;

        // HITL confirm proposal when agent is in hitl-confirm mode (never for external guests)
        if (agent.autonomyMode === 'hitl-confirm' && currentUser.orgRole !== 'guest') {
          const defaultProposalProjectId =
            agent.projectId ??
            (agent.knowledgeProjectIds.length === 1 ? agent.knowledgeProjectIds[0] : undefined);
          if (agent.allowedTools.includes('create_task')) {
            const suggestedTitle =
              lower.includes('timeout')
                ? 'Triage checkout timeout bug from sprint review'
                : allowedMeetings[0]?.actionItems[0]?.title
                  ? allowedMeetings[0].actionItems[0].title
                  : `Follow up (${agent.name}): ${trimmed.slice(0, 52)}`;
            actionProposal = {
              id: createUniqueId('act'),
              kind: 'create_task',
              label: 'Create Task',
              description: suggestedTitle,
              payload: {
                title: suggestedTitle,
                dueDate: addDaysIso(WORKSPACE_TODAY_ISO, 1),
                ...(defaultProposalProjectId ? { projectId: defaultProposalProjectId } : {}),
              },
            };
          } else if (agent.allowedTools.includes('draft_email')) {
            const draftTitle = agent.allowedTools.includes('search_approvals')
              ? 'Send Finance approval summary follow-up task'
              : `Send drafted update: ${trimmed.slice(0, 44)}`;
            actionProposal = {
              id: createUniqueId('act'),
              kind: 'create_task',
              label: 'Save Draft Task',
              description: draftTitle,
              payload: {
                title: draftTitle,
                dueDate: WORKSPACE_TODAY_ISO,
                ...(defaultProposalProjectId ? { projectId: defaultProposalProjectId } : {}),
              },
            };
          }
        }
      }

      const auditReason = rbacFilterNotice
        ? rbacFilterNotice
        : `Retrieved ${retrievedAssetIds.length} asset(s), ${allowedTasks.length} task(s), ${allowedMeetings.length} meeting(s), ${allowedApprovals.length} approval(s).`;

      const entry: AgentAuditEntry = {
        id: createUniqueId('aaud'),
        agentId: agent.id,
        agentName: agent.name,
        agentVisibility: agent.visibility,
        agentOwnerId: agent.ownerId,
        agentOwnerTeamId: agent.ownerTeamId,
        invokedByUserId: currentUser.id,
        surface,
        channelId,
        prompt: trimmed,
        outcome,
        reason: auditReason,
        retrievedAssetIds,
        blockedAssetIds,
        timestamp,
      };
      setAgentAuditLogs((prev) => [entry, ...prev]);
      setAgents((prev) =>
        prev.map((a) =>
          a.id === agent.id ? { ...a, usageCount: a.usageCount + 1, updatedAt: 'Just now' } : a
        )
      );

      if (agent.visibility !== 'personal') {
        appendAudit(
          'AI_RAG',
          outcome === 'blocked' ? 'AGENT_RETRIEVAL_BLOCKED' : 'AGENT_INVOKED',
          `@${agent.handle} (${surface})`,
          auditReason,
          outcome === 'blocked' ? 'BLOCKED' : 'ALLOWED'
        );
      }

      // Deliver output to requested surface
      if (surface === 'agents-playground') {
        const key = `${currentUser.id}:${agent.id}`;
        const userMsg: CopilotMessage = {
          id: createUniqueId('ag-u'),
          role: 'user',
          content: trimmed,
          timestamp: shortTime,
          agentId: agent.id,
        };
        const assistantMsg: CopilotMessage = {
          id: createUniqueId('ag-a'),
          role: 'assistant',
          content,
          timestamp: shortTime,
          agentId: agent.id,
          citations: verifiedCitations.length > 0 ? verifiedCitations : undefined,
          actionProposal,
          rbacFilterNotice,
        };
        setAgentPlaygroundMessages((prev) => ({
          ...prev,
          [key]: [...(prev[key] ?? []), userMsg, assistantMsg],
        }));
      } else if (surface === 'home') {
        const userMsg: CopilotMessage = {
          id: createUniqueId('cp-u'),
          role: 'user',
          content: trimmed,
          timestamp: shortTime,
          agentId: agent.id,
        };
        const assistantMsg: CopilotMessage = {
          id: createUniqueId('cp-a'),
          role: 'assistant',
          content,
          timestamp: shortTime,
          agentId: agent.id,
          citations: verifiedCitations.length > 0 ? verifiedCitations : undefined,
          actionProposal,
          rbacFilterNotice,
        };
        const autoTitle = `@${agent.handle}: ${trimmed.length > 28 ? `${trimmed.slice(0, 28).trim()}…` : trimmed}`;
        const validActiveSession =
          activeCopilotSession && canViewCopilotSession(currentUser, activeCopilotSession)
            ? activeCopilotSession
            : null;
        if (!validActiveSession) {
          const newSessionId = createUniqueId('cs');
          const createdSession: CopilotSession = {
            id: newSessionId,
            ownerId: currentUser.id,
            title: autoTitle,
            updatedAt: 'Just now',
            messages: [userMsg, assistantMsg],
            projectId: activeProjectScope ?? undefined,
            agentId: agent.id,
          };
          setCopilotSessions((prev) => [createdSession, ...prev]);
          setActiveCopilotSessionId(newSessionId);
        } else {
          const targetSessionId = validActiveSession.id;
          setCopilotSessions((prev) =>
            prev.map((session) => {
              if (session.id !== targetSessionId) return session;
              const shouldRename = session.messages.length === 0 || session.title === 'New chat';
              return {
                ...session,
                agentId: agent.id,
                title: shouldRename ? autoTitle : session.title,
                updatedAt: 'Just now',
                messages: [...session.messages, userMsg, assistantMsg],
              };
            })
          );
        }
      } else if ((surface === 'chat-dm' || surface === 'chat-group') && targetChannel) {
        const batch: ChatMessage[] = [];
        if (!skipUserMessage) {
          batch.push({
            id: createUniqueId('msg-u'),
            channelId: targetChannel.id,
            senderId: currentUser.id,
            timestamp: shortTime,
            content: trimmed,
          });
        }
        batch.push({
          id: createUniqueId('msg-ag'),
          channelId: targetChannel.id,
          senderId: agent.ownerId,
          senderAgentId: agent.id,
          timestamp: shortTime,
          content,
          citations: verifiedCitations.length > 0 ? verifiedCitations : undefined,
          proposedAction: actionProposal,
          rbacFilterNotice,
        });
        setMessages((prev) => [...prev, ...batch]);
      }
    },
    [
      agents,
      currentUser,
      teams,
      projects,
      channels,
      users,
      assets,
      spaces,
      aiExcludedFolders,
      tasks,
      meetings,
      calendarEvents,
      approvals,
      emails,
      getUserById,
      activeCopilotSession,
      activeProjectScope,
      appendAudit,
      showToast,
    ]
  );

  const confirmPlaygroundAgentAction = useCallback(
    (agentId: string, messageId: string) => {
      const key = `${currentUser.id}:${agentId}`;
      const list = agentPlaygroundMessages[key] ?? [];
      const target = list.find((m) => m.id === messageId);
      const proposal = target?.actionProposal;
      if (!proposal || proposal.confirmed || proposal.cancelled) return;
      const ag = agents.find((a) => a.id === agentId);
      if (!ag || !canViewAgent(currentUser, ag, teams, projects)) {
        showToast('Action restricted', 'You do not have permission to execute this action.', 'info');
        return;
      }
      if (!executeCopilotProposal(proposal, ag.name)) return;
      setAgentPlaygroundMessages((prev) => ({
        ...prev,
        [key]: (prev[key] ?? []).map((m) =>
          m.id === messageId && m.actionProposal
            ? { ...m, actionProposal: { ...m.actionProposal, confirmed: true } }
            : m
        ),
      }));
    },
    [currentUser, agentPlaygroundMessages, agents, teams, projects, executeCopilotProposal, showToast]
  );

  const dismissPlaygroundAgentAction = useCallback(
    (agentId: string, messageId: string) => {
      const key = `${currentUser.id}:${agentId}`;
      setAgentPlaygroundMessages((prev) => ({
        ...prev,
        [key]: (prev[key] ?? []).map((m) =>
          m.id === messageId && m.actionProposal
            ? { ...m, actionProposal: { ...m.actionProposal, cancelled: true } }
            : m
        ),
      }));
    },
    [currentUser.id]
  );

  const confirmChatAgentAction = useCallback(
    (messageId: string) => {
      const target = messages.find((m) => m.id === messageId);
      const proposal = target?.proposedAction;
      if (!target || !proposal || proposal.confirmed || proposal.cancelled) return;
      const ch = channels.find((c) => c.id === target.channelId);
      if (!ch || !canViewChannel(currentUser, ch)) {
        showToast('Action restricted', 'You do not have access to this channel.', 'info');
        return;
      }
      if (currentUser.orgRole === 'guest' && proposal.kind !== 'schedule_meeting') {
        showToast(
          'Action restricted',
          'External guests cannot confirm workspace write actions.',
          'info'
        );
        return;
      }
      const ag = target.senderAgentId
        ? agents.find((a) => a.id === target.senderAgentId)
        : undefined;
      if (ag && !canViewAgent(currentUser, ag, teams, projects)) {
        showToast('Action restricted', 'You do not have permission to use this agent.', 'info');
        return;
      }
      if (!executeCopilotProposal(proposal, ag?.name)) return;
      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId && m.proposedAction
            ? { ...m, proposedAction: { ...m.proposedAction, confirmed: true } }
            : m
        )
      );
    },
    [messages, channels, currentUser, agents, teams, projects, executeCopilotProposal, showToast]
  );

  const dismissChatAgentAction = useCallback((messageId: string) => {
    setMessages((prev) =>
      prev.map((m) =>
        m.id === messageId && m.proposedAction
          ? { ...m, proposedAction: { ...m.proposedAction, cancelled: true } }
          : m
      )
    );
  }, []);

  const pendingApprovalsCount = useMemo(
    () => approvals.filter((a) => isApprovalPendingForUser(currentUser, a)).length,
    [approvals, currentUser]
  );
  const openTasksCount = useMemo(
    () =>
      tasks.filter((t) => {
        if (
          t.completed ||
          t.issueType === 'epic' ||
          t.status === 'triage' ||
          t.status === 'declined' ||
          t.assigneeId !== currentUserId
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
      }).length,
    [tasks, currentUserId, projects, currentUser, teams]
  );
  const unreadChatCount = useMemo(
    () =>
      channels
        .filter((c) => {
          if (!canViewChannel(currentUser, c)) return false;
          if (!c.agentDmId) return true;
          const ag = agents.find((a) => a.id === c.agentDmId);
          return Boolean(ag && canViewAgent(currentUser, ag, teams, projects));
        })
        .reduce((sum, c) => sum + getChannelUnreadCount(c, currentUser.id), 0),
    [channels, currentUser, agents, teams, projects]
  );
  const unreadMailCount = useMemo(
    () =>
      emails.filter(
        (e) => canViewEmail(currentUser, e) && e.folder === 'inbox' && e.unread
      ).length,
    [emails, currentUser]
  );

  const value: AchillesContextValue = {
    darkMode,
    toggleDarkMode,
    appMode,
    setAppMode,
    docsTab,
    setDocsTab,
    openDocsSection,
    docsScrollQuery,
    clearDocsScrollQuery,
    activeModule,
    setActiveModule,
    homeInConversation,
    setHomeInConversation,
    canGoBack,
    canGoForward,
    goBack,
    goForward,
    navExpanded,
    setNavExpanded,
    toggleNavExpanded,
    sidebarOpen,
    setSidebarOpen,
    copilotOpen,
    setCopilotOpen,
    searchOpen,
    setSearchOpen,
    organization,
    updateOrganizationCalendarSettings,
    isDemoMode,
    currentUser,
    switchCurrentUser,
    users,
    setCurrentUserStatus,
    getUserById,
    departments,
    groups,
    teams,
    createTeam,
    updateTeam,
    deleteTeam,
    spaceCreationPolicy,
    setSpaceCreationPolicy,
    externalContacts,
    contactsTab,
    setContactsTab,
    selectedDepartmentId,
    setSelectedDepartmentId,
    channels,
    activeChannelId,
    setActiveChannelId,
    messages,
    chatFilter,
    setChatFilter,
    createGroupOpen,
    setCreateGroupOpen,
    createGroupPreselectedUserIds,
    openCreateGroupModal,
    startDmOpen,
    setStartDmOpen,
    openStartDmModal,
    addMembersOpen,
    setAddMembersOpen,
    createGroupChat,
    addMembersToChannel,
    sendMessage,
    toggleReaction,
    convertMessageToTask,
    openDmWithUser,
    emails,
    mailFolder,
    setMailFolder,
    activeEmailId,
    setActiveEmailId,
    composeMailOpen,
    setComposeMailOpen,
    composeMailTo,
    composeMailSubject,
    openComposeMail,
    sendEmail,
    replyToEmail,
    toggleStarEmail,
    archiveEmail,
    markEmailRead,
    convertEmailToTask,
    shareEmailToChat,
    calendarLayers,
    toggleCalendarLayer,
    calendarEvents,
    meetingRooms,
    calendarSelectedDate,
    setCalendarSelectedDate,
    calendarViewMode,
    setCalendarViewMode,
    calendarShowNonWorkingDays,
    setCalendarShowNonWorkingDays,
    createEventPrefill,
    openCreateEventModal,
    createEventModalOpen,
    setCreateEventModalOpen,
    addCalendarEvent,
    primaryTimezone,
    setPrimaryTimezone,
    secondaryTimezone,
    setSecondaryTimezone,
    meetings,
    activeMeetingId,
    setActiveMeetingId,
    createMeetingModalOpen,
    setCreateMeetingModalOpen,
    createMeeting,
    startMeeting,
    endMeeting,
    pushMeetingActionToTasks,
    assets,
    spaces,
    selectedSpaceId,
    setSelectedSpaceId,
    createSpace,
    updateSpace,
    deleteSpace,
    moveAssetToSpace,
    activeAssetId,
    setActiveAssetId,
    openWorkspaceAsset,
    workspaceTypeFilter,
    setWorkspaceTypeFilter,
    driveSection,
    setDriveSection,
    selectedWikiSpace,
    setSelectedWikiSpace,
    createWorkspaceAsset,
    toggleStarAsset,
    setAssetProjects,
    toggleAssetProject,
    shareModalAssetId,
    setShareModalAssetId,
    updateAssetSharing,
    addGuestToAsset,
    baseRecords,
    baseAccounts,
    addBaseAccount,
    updateBaseAccountHealth,
    updateBaseAccount,
    baseMilestones,
    addBaseMilestone,
    updateBaseMilestoneStatus,
    updateBaseMilestone,
    updateBaseRecord,
    deleteBaseRecords,
    baseCustomFields,
    addBaseCustomField,
    updateBaseRecordCustomField,
    activeBaseTableId,
    setActiveBaseTableId,
    activeBaseViewMode,
    setActiveBaseViewMode,
    baseCustomTables,
    addBaseCustomTable,
    addBaseCustomTableRow,
    updateBaseCustomTableCell,
    deleteBaseCustomTableRows,
    addBaseCustomTableColumn,
    baseApps,
    createBaseAppFromPrompt,
    updateBaseApp,
    toggleBaseAppPublish,
    baseAutomations,
    addBaseAutomation,
    toggleBaseAutomation,
    runBaseAutomation,
    baseTemplateModalOpen,
    setBaseTemplateModalOpen,
    openBaseTemplateModal,
    createBaseFromTemplate,
    updateBaseRecordStage,
    runAiFillOnBase,
    addBaseRecord,
    createIssueModalOpen,
    setCreateIssueModalOpen,
    activeProjectScope,
    setActiveProjectScope,
    projectDialogState,
    openCreateProjectDialog,
    openEditProjectDialog,
    closeProjectDialog,
    tasks,
    projects,
    sprints,
    startSprint,
    completeSprint,
    createSprint,
    toggleTaskSubtask,
    addTaskSubtask,
    addTaskComment,
    taskScope,
    setTaskScope,
    activeProjectId,
    setActiveProjectId,
    selectedTaskId,
    setSelectedTaskId,
    tasksFilter,
    setTasksFilter,
    tasksSourceFilter,
    setTasksSourceFilter,
    toggleTask,
    updateTask,
    createProject,
    updateProject,
    addTask,
    reportIssue,
    acceptTriageIssue,
    declineTriageIssue,
    approvals,
    approvalsFilter,
    setApprovalsFilter,
    selectedApprovalId,
    setSelectedApprovalId,
    createApprovalModalOpen,
    setCreateApprovalModalOpen,
    decideApproval,
    createApprovalRequest,
    adminTab,
    setAdminTab,
    watermarkEnabled,
    setWatermarkEnabled,
    dlpBlockDownload,
    setDlpBlockDownload,
    dlpBlockCopy,
    setDlpBlockCopy,
    aiProvider,
    setAiProvider,
    aiExcludedFolders,
    toggleAiExcludedFolder,
    auditLogs,
    notifications,
    markNotificationRead,
    markAllNotificationsRead,
    dndEnabled,
    toggleDnd,
    copilotSessions,
    activeCopilotSessionId,
    copilotDockPosition,
    setCopilotDockPosition,
    copilotScope,
    setCopilotScope,
    copilotFocusTick,
    triggerCopilotFocus,
    selectCopilotSession,
    startNewCopilotSession,
    deleteCopilotSession,
    copilotMessages,
    sendCopilotPrompt,
    confirmCopilotAction,
    dismissCopilotAction,
    summarizeActiveChatThread,
    agents,
    activeAgentId,
    setActiveAgentId,
    activeAgentsView,
    setActiveAgentsView,
    activeAgentDetailTab,
    setActiveAgentDetailTab,
    homeSelectedAgentId,
    setHomeSelectedAgentId,
    agentAuditLogs,
    agentPlaygroundMessages,
    agentDialogOpen,
    setAgentDialogOpen,
    createAgent,
    updateAgent,
    deleteAgent,
    toggleAgentStatus,
    openAgent,
    openAgentsDirectory,
    inviteAgentToChannel,
    removeAgentFromChannel,
    openOrCreateAgentDm,
    invokeAgentPrompt,
    confirmPlaygroundAgentAction,
    dismissPlaygroundAgentAction,
    confirmChatAgentAction,
    dismissChatAgentAction,
    navigateToEntity,
    showToast,
    pendingApprovalsCount,
    openTasksCount,
    unreadChatCount,
    unreadMailCount,
  };

  return <AchillesContext.Provider value={value}>{children}</AchillesContext.Provider>;
};

export function useAchilles() {
  const ctx = useContext(AchillesContext);
  if (!ctx) throw new Error('useAchilles must be used within AchillesProvider');
  return ctx;
}
