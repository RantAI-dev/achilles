import type { components } from '../api/schema.gen';
import type { SecondaryTimezoneId, TimezoneId } from '../lib/schedule';
import type {
  AgentAuditEntry,
  AgentAuditSurface,
  AgentDefinition,
  AiExcludedFolder,
  AiProviderMode,
  AppMode,
  ApprovalRequest,
  AuditLogEntry,
  BaseAccount,
  BaseAutomationRule,
  BaseCustomApp,
  BaseCustomFieldDef,
  BaseCustomTable,
  BaseCustomTableColumn,
  BaseMilestone,
  BaseRecord,
  BaseStage,
  BaseTemplateId,
  BaseViewMode,
  CalendarEvent,
  CalendarLayer,
  CalendarViewMode,
  ChatChannel,
  ChatLinkPreview,
  ChatMessage,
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
export type AdminTab = 'dlp' | 'sso' | 'ai_gov' | 'audit' | 'teams' | 'users';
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

export interface AchillesContextValue {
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
  resetDemoData: () => void;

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
  applyDirectory: (
    entries: components['schemas']['DirectoryEntryResponse'][],
    teams?: components['schemas']['TeamResponse'][]
  ) => void;
  setTeamDefaultSpace: (teamId: string, spaceId: string | null) => void;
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
