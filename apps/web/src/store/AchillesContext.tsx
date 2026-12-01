import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import {
  CURRENT_USER_ID,
  SEED_AI_EXCLUDED_FOLDERS,
  SEED_APPROVALS,
  SEED_ASSETS,
  SEED_AUDIT_LOGS,
  SEED_BASE_ACCOUNTS,
  SEED_BASE_APPS,
  SEED_BASE_MILESTONES,
  SEED_BASE_RECORDS,
  SEED_CALENDAR_EVENTS,
  SEED_CHANNELS,
  SEED_COPILOT_SESSIONS,
  SEED_DEPARTMENTS,
  SEED_EMAILS,
  SEED_EXTERNAL_CONTACTS,
  SEED_GROUPS,
  SEED_MEETINGS,
  SEED_MESSAGES,
  SEED_NOTIFICATIONS,
  SEED_PROJECTS,
  SEED_SPRINTS,
  SEED_TASKS,
  SEED_USERS,
} from '../data/seedData';
import {
  WORKSPACE_TODAY_ISO,
  addDaysIso,
  getTaskDateBucket,
  normalizeTaskDate,
} from '../lib/taskDates';
import type {
  AiExcludedFolder,
  AiProviderMode,
  AppMode,
  ApprovalRequest,
  AuditLogEntry,
  BaseAccount,
  BaseAppLayout,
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
  ChatChannel,
  ChatLinkPreview,
  ChatMessage,
  CopilotMessage,
  CopilotSession,
  DepartmentNode,
  DriveSection,
  EmailMessage,
  ExternalContact,
  InboxNotification,
  MailFolder,
  MeetingRecord,
  ModuleId,
  PresenceStatus,
  SharedGuest,
  TaskActivityEntry,
  TaskIssueType,
  TaskItem,
  TaskPriority,
  TaskProject,
  TaskSourceType,
  TaskSprint,
  TaskStatus,
  UserGroup,
  UserProfile,
  WorkspaceAsset,
  WorkspaceAssetType,
} from '../types/achilles';

export type DocsTab = 'prd' | 'architecture';
export type AdminTab = 'dlp' | 'sso' | 'ai_gov' | 'audit';
export type ContactsTab = 'org' | 'groups' | 'external';
export type ApprovalsFilter = 'pending' | 'approved' | 'rejected' | 'all';
export type TasksFilter = 'all' | 'today' | 'upcoming' | 'overdue' | 'completed';
export type TaskScope = 'my' | 'project' | 'triage' | 'reported';
export type ChatFilter = 'all' | 'unread' | 'groups' | 'dms';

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
  navExpanded: boolean;
  setNavExpanded: (expanded: boolean) => void;
  toggleNavExpanded: () => void;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  copilotOpen: boolean;
  setCopilotOpen: (open: boolean) => void;
  searchOpen: boolean;
  setSearchOpen: (open: boolean) => void;

  // Current User & Contacts
  currentUser: UserProfile;
  users: UserProfile[];
  setCurrentUserStatus: (status: PresenceStatus) => void;
  getUserById: (id: string) => UserProfile;
  departments: DepartmentNode[];
  groups: UserGroup[];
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
  shareEmailToChat: (emailId: string) => void;

  // Calendar
  calendarLayers: Record<CalendarLayer, boolean>;
  toggleCalendarLayer: (layer: CalendarLayer) => void;
  calendarEvents: CalendarEvent[];
  addCalendarEvent: (ev: Omit<CalendarEvent, 'id'>) => void;
  secondaryTimezone: 'SGT (UTC+8)' | 'UTC (UTC+0)' | 'PST (UTC-8)';
  setSecondaryTimezone: (tz: 'SGT (UTC+8)' | 'UTC (UTC+0)' | 'PST (UTC-8)') => void;

  // Meetings
  meetings: MeetingRecord[];
  activeMeetingId: string;
  setActiveMeetingId: (id: string) => void;
  pushMeetingActionToTasks: (meetingId: string, actionItemId: string) => void;

  // Workspace
  assets: WorkspaceAsset[];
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
    options?: { backingBaseId?: string; skipToast?: boolean }
  ) => void;
  toggleStarAsset: (assetId: string) => void;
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
  createBaseAppFromPrompt: (baseAssetId: string, prompt: string) => BaseCustomApp;
  updateBaseApp: (appId: string, patch: Partial<Omit<BaseCustomApp, 'id'>>) => void;
  toggleBaseAppPublish: (appId: string) => void;
  baseTemplateModalOpen: boolean;
  setBaseTemplateModalOpen: (open: boolean) => void;
  openBaseTemplateModal: () => void;
  createBaseFromTemplate: (template: BaseTemplateId, customTitle?: string) => void;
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
  createProject: (input: {
    name: string;
    color?: string;
    description?: string;
    memberIds?: string[];
  }) => string;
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
  decideApproval: (approvalId: string, decision: 'approved' | 'rejected', note?: string) => void;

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
  selectCopilotSession: (id: string) => void;
  startNewCopilotSession: () => void;
  deleteCopilotSession: (id: string) => void;
  copilotMessages: CopilotMessage[];
  sendCopilotPrompt: (prompt: string) => void;
  confirmCopilotAction: (messageId: string) => void;
  summarizeActiveChatThread: () => void;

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

function nowTimeStr() {
  const d = new Date();
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

function buildTemplateRecords(template: BaseTemplateId, tableId: string): BaseRecord[] {
  const ts = Date.now();
  if (template === 'project') {
    return [
      {
        id: `rec-${ts}-1`,
        tableId,
        title: 'Kickoff & Scope Alignment',
        ownerId: CURRENT_USER_ID,
        department: 'Product',
        stage: 'Done',
        priority: 'P0',
        budget: 2500,
        targetDate: '2026-12-02',
        notes: 'Confirm deliverables, timeline, and team owners.',
        aiFieldSummary: 'Completed on schedule; owners assigned across Product & Design.',
        aiFilled: true,
      },
      {
        id: `rec-${ts}-2`,
        tableId,
        title: 'Customer Walkthrough Screens',
        ownerId: 'u-maya',
        department: 'Design',
        stage: 'In Progress',
        priority: 'P0',
        budget: 6000,
        targetDate: '2026-12-08',
        notes: 'Update interactive flows for onboarding and checkout.',
        aiFieldSummary: '',
        aiFilled: false,
      },
      {
        id: `rec-${ts}-3`,
        tableId,
        title: 'QA & Launch Readiness Checklist',
        ownerId: 'u-jordan',
        department: 'Engineering',
        stage: 'Review',
        priority: 'P1',
        budget: 4000,
        targetDate: '2026-12-11',
        notes: 'Verify desktop and mobile checks before launch day.',
        aiFieldSummary: '',
        aiFilled: false,
      },
      {
        id: `rec-${ts}-4`,
        tableId,
        title: 'Release Newsletter & Blog Post',
        ownerId: 'u-hannah',
        department: 'Marketing',
        stage: 'Backlog',
        priority: 'P1',
        budget: 1800,
        targetDate: '2026-12-15',
        notes: 'Prepare customer announcement and Help Center links.',
        aiFieldSummary: '',
        aiFilled: false,
      },
    ];
  }

  if (template === 'crm') {
    return [
      {
        id: `rec-${ts}-1`,
        tableId,
        title: 'Northstar Studio — Annual Team Plan',
        ownerId: CURRENT_USER_ID,
        department: 'Sales',
        stage: 'Review',
        priority: 'P0',
        budget: 14400,
        targetDate: '2026-12-06',
        notes: 'Proposal sent to Taylor Scott; reviewing 25 team seats.',
        aiFieldSummary: 'Warm lead — design team already collaborating via guest links.',
        aiFilled: true,
      },
      {
        id: `rec-${ts}-2`,
        tableId,
        title: 'Brightline Legal — Workspace Pilot',
        ownerId: 'u-chris',
        department: 'Sales',
        stage: 'In Progress',
        priority: 'P1',
        budget: 9600,
        targetDate: '2026-12-12',
        notes: 'Sam Rivera evaluating Docs sharing controls and Approvals.',
        aiFieldSummary: '',
        aiFilled: false,
      },
      {
        id: `rec-${ts}-3`,
        tableId,
        title: 'CloudHost Inc. — Co-Marketing Partnership',
        ownerId: 'u-hannah',
        department: 'Marketing',
        stage: 'Done',
        priority: 'P1',
        budget: 8000,
        targetDate: '2026-11-30',
        notes: 'Signed Q4 joint webinar agreement with Casey Nguyen.',
        aiFieldSummary: 'Closed Won — webinar scheduled for mid-December.',
        aiFilled: true,
      },
      {
        id: `rec-${ts}-4`,
        tableId,
        title: 'Summit Retail — Operations Hub',
        ownerId: 'u-elena',
        department: 'Operations',
        stage: 'Backlog',
        priority: 'P2',
        budget: 12000,
        targetDate: '2026-12-20',
        notes: 'Introductory discovery call scheduled for next Tuesday.',
        aiFieldSummary: '',
        aiFilled: false,
      },
    ];
  }

  if (template === 'issues') {
    return [
      {
        id: `rec-${ts}-1`,
        tableId,
        title: 'Mobile menu overlaps filter bar on small screens',
        ownerId: 'u-david',
        department: 'Engineering',
        stage: 'In Progress',
        priority: 'P0',
        budget: 0,
        targetDate: '2026-12-03',
        notes: 'Reported on iOS Safari viewport width 375px.',
        aiFieldSummary: 'High priority UI fix; David testing responsive flex wrap.',
        aiFilled: true,
      },
      {
        id: `rec-${ts}-2`,
        tableId,
        title: 'Allow PDF export from Budget Sheets',
        ownerId: 'u-jordan',
        department: 'Engineering',
        stage: 'Review',
        priority: 'P1',
        budget: 0,
        targetDate: '2026-12-06',
        notes: 'Requested by Finance for monthly board packets.',
        aiFieldSummary: '',
        aiFilled: false,
      },
      {
        id: `rec-${ts}-3`,
        tableId,
        title: 'Show keyboard shortcut hint in Search bar',
        ownerId: 'u-maya',
        department: 'Design',
        stage: 'Done',
        priority: 'P2',
        budget: 0,
        targetDate: '2026-11-29',
        notes: 'Added Cmd+K badge inside top navigation search button.',
        aiFieldSummary: 'Resolved — shipped across desktop breakpoints.',
        aiFilled: true,
      },
      {
        id: `rec-${ts}-4`,
        tableId,
        title: 'Improve empty state copy for new Base tables',
        ownerId: CURRENT_USER_ID,
        department: 'Product',
        stage: 'Backlog',
        priority: 'P2',
        budget: 0,
        targetDate: '2026-12-14',
        notes: 'Add quick button to insert sample rows or import CSV.',
        aiFieldSummary: '',
        aiFilled: false,
      },
    ];
  }

  return [
    {
      id: `rec-${ts}-1`,
      tableId,
      title: 'Sample Item 1',
      ownerId: CURRENT_USER_ID,
      department: 'Product',
      stage: 'Backlog',
      priority: 'P1',
      budget: 0,
      targetDate: '2026-12-10',
      notes: 'Click to edit details, assign owners, or run Copilot AI Fill.',
      aiFieldSummary: '',
      aiFilled: false,
    },
    {
      id: `rec-${ts}-2`,
      tableId,
      title: 'Sample Item 2',
      ownerId: 'u-jordan',
      department: 'Engineering',
      stage: 'In Progress',
      priority: 'P1',
      budget: 0,
      targetDate: '2026-12-12',
      notes: 'Switch between Grid, Kanban, Dashboard, and Automation views above.',
      aiFieldSummary: '',
      aiFilled: false,
    },
  ];
}

export const AchillesProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [darkMode, setDarkMode] = useState(false);
  const [appMode, setAppMode] = useState<AppMode>('prototype');
  const [docsTab, setDocsTab] = useState<DocsTab>('prd');
  const [docsScrollQuery, setDocsScrollQuery] = useState<string | null>(null);

  const [activeModule, setActiveModuleState] = useState<ModuleId>('home');
  const [navExpanded, setNavExpanded] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [copilotOpen, setCopilotOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);

  const [users, setUsers] = useState<UserProfile[]>(SEED_USERS);
  const [contactsTab, setContactsTab] = useState<ContactsTab>('org');
  const [selectedDepartmentId, setSelectedDepartmentId] = useState<string>('dept-root');

  const [channels, setChannels] = useState<ChatChannel[]>(SEED_CHANNELS);
  const [activeChannelId, setActiveChannelIdState] = useState<string>('ch-product');
  const [messages, setMessages] = useState<ChatMessage[]>(SEED_MESSAGES);
  const [chatFilter, setChatFilter] = useState<ChatFilter>('all');
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [createGroupPreselectedUserIds, setCreateGroupPreselectedUserIds] = useState<string[]>([]);
  const [startDmOpen, setStartDmOpen] = useState(false);
  const [addMembersOpen, setAddMembersOpen] = useState(false);

  const [emails, setEmails] = useState<EmailMessage[]>(SEED_EMAILS);
  const [mailFolder, setMailFolderState] = useState<MailFolder>('inbox');
  const [activeEmailId, setActiveEmailIdState] = useState<string | null>('mail-1');
  const [composeMailOpen, setComposeMailOpen] = useState(false);
  const [composeMailTo, setComposeMailTo] = useState('');
  const [composeMailSubject, setComposeMailSubject] = useState('');

  const [calendarLayers, setCalendarLayers] = useState<Record<CalendarLayer, boolean>>({
    personal: true,
    team: true,
    rooms: true,
  });
  const [calendarEvents, setCalendarEvents] = useState<CalendarEvent[]>(SEED_CALENDAR_EVENTS);
  const [secondaryTimezone, setSecondaryTimezone] = useState<'SGT (UTC+8)' | 'UTC (UTC+0)' | 'PST (UTC-8)'>(
    'UTC (UTC+0)'
  );

  const [meetings, setMeetings] = useState<MeetingRecord[]>(SEED_MEETINGS);
  const [activeMeetingId, setActiveMeetingId] = useState<string>('mtg-1');

  const [assets, setAssets] = useState<WorkspaceAsset[]>(SEED_ASSETS);
  const [activeAssetId, setActiveAssetId] = useState<string | null>(null);
  const [workspaceTypeFilter, setWorkspaceTypeFilter] = useState<WorkspaceAssetType | 'all'>('all');
  const [driveSection, setDriveSection] = useState<DriveSection>('all');
  const [selectedWikiSpace, setSelectedWikiSpace] = useState<string | null>(null);
  const [shareModalAssetId, setShareModalAssetId] = useState<string | null>(null);

  const [baseRecords, setBaseRecords] = useState<BaseRecord[]>(SEED_BASE_RECORDS);
  const [baseAccounts, setBaseAccounts] = useState<BaseAccount[]>(SEED_BASE_ACCOUNTS);
  const [baseMilestones, setBaseMilestones] = useState<BaseMilestone[]>(SEED_BASE_MILESTONES);
  const [baseCustomFields, setBaseCustomFields] = useState<BaseCustomFieldDef[]>([]);
  const [activeBaseTableId, setActiveBaseTableId] = useState<string>('initiatives');
  const [activeBaseViewMode, setActiveBaseViewMode] = useState<BaseViewMode>('table');
  const [baseCustomTables, setBaseCustomTables] = useState<BaseCustomTable[]>([]);
  const [baseApps, setBaseApps] = useState<BaseCustomApp[]>(SEED_BASE_APPS);
  const [baseTemplateModalOpen, setBaseTemplateModalOpen] = useState(false);

  useEffect(() => {
    setActiveBaseTableId('initiatives');
    setActiveBaseViewMode('table');
  }, [activeAssetId]);

  const [tasks, setTasks] = useState<TaskItem[]>(SEED_TASKS);
  const [projects, setProjects] = useState<TaskProject[]>(SEED_PROJECTS);
  const [sprints, setSprints] = useState<TaskSprint[]>(SEED_SPRINTS);
  const [taskScope, setTaskScope] = useState<TaskScope>('my');
  const [activeProjectId, setActiveProjectId] = useState<string>('proj-website');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [tasksFilter, setTasksFilter] = useState<TasksFilter>('today');
  const [tasksSourceFilter, setTasksSourceFilter] = useState<TaskSourceType | 'all'>('all');

  const [approvals, setApprovals] = useState<ApprovalRequest[]>(SEED_APPROVALS);
  const [approvalsFilter, setApprovalsFilter] = useState<ApprovalsFilter>('pending');
  const [selectedApprovalId, setSelectedApprovalId] = useState<string>('apr-1');

  const [adminTab, setAdminTab] = useState<AdminTab>('dlp');
  const [watermarkEnabled, setWatermarkEnabledState] = useState<boolean>(false);
  const [dlpBlockDownload, setDlpBlockDownload] = useState<boolean>(true);
  const [dlpBlockCopy, setDlpBlockCopy] = useState<boolean>(false);
  const [aiProvider, setAiProviderState] = useState<AiProviderMode>('managed_cloud');
  const [aiExcludedFolders, setAiExcludedFolders] = useState<AiExcludedFolder[]>(SEED_AI_EXCLUDED_FOLDERS);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>(SEED_AUDIT_LOGS);

  const [notifications, setNotifications] = useState<InboxNotification[]>(SEED_NOTIFICATIONS);
  const [dndEnabled, setDndEnabled] = useState<boolean>(false);

  const [copilotSessions, setCopilotSessions] = useState<CopilotSession[]>(SEED_COPILOT_SESSIONS);
  const [activeCopilotSessionId, setActiveCopilotSessionId] = useState<string>(
    SEED_COPILOT_SESSIONS[0].id
  );
  const [copilotDockPosition, setCopilotDockPosition] = useState<'bottom' | 'right'>('bottom');

  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }, [darkMode]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        setCopilotOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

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
      status: AuditLogEntry['status'] = 'RECORDED'
    ) => {
      const entry: AuditLogEntry = {
        id: `aud-${Date.now()}`,
        timestamp: new Date().toLocaleTimeString('en-GB', { hour12: false }),
        actorId: CURRENT_USER_ID,
        category,
        action,
        target,
        status,
        detail,
      };
      setAuditLogs((prev) => [entry, ...prev]);
    },
    []
  );

  const toggleDarkMode = useCallback(() => setDarkMode((d) => !d), []);
  const toggleNavExpanded = useCallback(() => setNavExpanded((prev) => !prev), []);

  const setActiveModule = useCallback((mod: ModuleId) => {
    setAppMode('prototype');
    setActiveModuleState(mod);
  }, []);

  const openDocsSection = useCallback((tab: DocsTab, headingQuery?: string) => {
    setDocsTab(tab);
    setAppMode('docs');
    if (headingQuery) {
      setDocsScrollQuery(headingQuery);
    }
  }, []);

  const clearDocsScrollQuery = useCallback(() => setDocsScrollQuery(null), []);

  const currentUser = useMemo(
    () => users.find((u) => u.id === CURRENT_USER_ID) ?? users[0],
    [users]
  );

  const getUserById = useCallback(
    (id: string) => users.find((u) => u.id === id) ?? users[0],
    [users]
  );

  const setCurrentUserStatus = useCallback(
    (status: PresenceStatus) => {
      setUsers((prev) => prev.map((u) => (u.id === CURRENT_USER_ID ? { ...u, status } : u)));
      showToast('Presence updated', 'Status synced across Chat, Contacts, and Calendar.', 'info');
    },
    [showToast]
  );

  const setActiveChannelId = useCallback((id: string) => {
    setActiveChannelIdState(id);
    setChannels((prev) => prev.map((c) => (c.id === id ? { ...c, unread: 0 } : c)));
  }, []);

  const openCreateGroupModal = useCallback((preselectedUserIds: string[] = []) => {
    setCreateGroupPreselectedUserIds(preselectedUserIds);
    setAppMode('prototype');
    setActiveModuleState('chat');
    setCreateGroupOpen(true);
  }, []);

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
      const cleanedName = input.name.trim().replace(/^#/, '').slice(0, 48);
      const finalName = cleanedName || `Team Group ${Date.now().toString().slice(-3)}`;
      const uniqueMembers = Array.from(new Set([CURRENT_USER_ID, ...input.memberIds]));
      const newChannelId = `ch-${Date.now()}`;

      const newChannel: ChatChannel = {
        id: newChannelId,
        name: finalName,
        kind: 'channel',
        private: Boolean(input.isPrivate),
        deptSynced: Boolean(input.deptSynced),
        unread: 0,
        description: input.description?.trim() || `Group conversation with ${uniqueMembers.length} members.`,
        memberIds: uniqueMembers,
      };

      const memberNames = uniqueMembers
        .filter((id) => id !== CURRENT_USER_ID)
        .map((id) => getUserById(id).name.split(' ')[0]);
      const invitedSummary =
        memberNames.length > 0 ? ` with ${memberNames.join(', ')}` : '';

      const systemMsg: ChatMessage = {
        id: `msg-sys-${Date.now()}`,
        channelId: newChannelId,
        senderId: CURRENT_USER_ID,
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
    [currentUser.name, getUserById]
  );

  const addMembersToChannel = useCallback(
    (channelId: string, memberIds: string[]) => {
      const ch = channels.find((c) => c.id === channelId);
      if (!ch) return;
      const toAdd = memberIds.filter((id) => !ch.memberIds.includes(id));
      if (toAdd.length === 0) return;

      const addedNames = toAdd.map((id) => getUserById(id).name).join(', ');
      setChannels((prev) =>
        prev.map((c) =>
          c.id === channelId ? { ...c, memberIds: [...c.memberIds, ...toAdd] } : c
        )
      );
      const sysMsg: ChatMessage = {
        id: `msg-sys-${Date.now()}`,
        channelId,
        senderId: CURRENT_USER_ID,
        timestamp: nowTimeStr(),
        isSystem: true,
        content: `${currentUser.name} added ${addedNames} to #${ch.name}.`,
      };
      setMessages((prev) => [...prev, sysMsg]);
      setAddMembersOpen(false);
      toast.success('Members added', {
        description: `Added ${addedNames} to #${ch.name}.`,
      });
    },
    [channels, currentUser.name, getUserById]
  );

  const sendMessage = useCallback(
    (channelId: string, content: string, urgent = false, linkPreview?: ChatLinkPreview) => {
      const trimmed = content.trim();
      if (!trimmed && !linkPreview) return;
      const msg: ChatMessage = {
        id: `msg-${Date.now()}`,
        channelId,
        senderId: CURRENT_USER_ID,
        timestamp: nowTimeStr(),
        content: trimmed || `Shared Workspace asset: ${linkPreview?.title}`,
        urgent,
        linkPreview,
      };
      setMessages((prev) => [...prev, msg]);
    },
    []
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
      const id = `tsk-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
      const status: TaskStatus = input.status ?? 'todo';
      const completed = status === 'done' || status === 'declined';
      const startDate =
        input.startDate !== undefined ? normalizeTaskDate(input.startDate) : WORKSPACE_TODAY_ISO;
      const dueDate =
        input.dueDate !== undefined ? normalizeTaskDate(input.dueDate) : WORKSPACE_TODAY_ISO;
      const targetProj = input.projectId ? projects.find((p) => p.id === input.projectId) : undefined;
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
        reporterId: input.reporterId ?? CURRENT_USER_ID,
        sourceType: input.sourceType ?? 'personal',
        sourceLabel: input.sourceLabel ?? 'Personal To-Do',
        sourceModule: input.sourceModule ?? 'tasks',
        sourceEntityId: input.sourceEntityId,
        assigneeId: input.assigneeId ?? CURRENT_USER_ID,
        projectId: input.projectId,
        notes: input.notes,
      };
      setTasks((prev) => [item, ...prev]);
      return id;
    },
    [projects, tasks, generateNextTaskKey]
  );

  const updateTask = useCallback(
    (taskId: string, patch: Partial<Omit<TaskItem, 'id'>>) => {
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
              id: `act-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
              actorId: CURRENT_USER_ID,
              text: `Marked Done by ${currentUser.name}`,
              timestamp: 'Just now',
            };
            next.activityLog = [...(t.activityLog ?? []), entry];
          }
          return next;
        })
      );
    },
    [currentUser.name]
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
      const id = `tsk-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
      const reporterId = input.reporterId ?? CURRENT_USER_ID;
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
        id: `act-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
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
        id: `notif-tri-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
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
    [projects, tasks, generateNextTaskKey, getUserById, currentUser, showToast]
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
        id: `act-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        actorId: CURRENT_USER_ID,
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
            triagedById: CURRENT_USER_ID,
            triagedAt: 'Just now',
            triageDecision: 'accepted',
            priority: opts.priority ?? t.priority,
            activityLog: [...(t.activityLog ?? []), entry],
          };
        })
      );

      if (target.reporterId) {
        const notif: InboxNotification = {
          id: `notif-acc-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          kind: 'task',
          title: `${nextKey} accepted by ${currentUser.name}`,
          preview: `Assigned to ${assignee.name} · Added to ${destLabel}`,
          actorId: CURRENT_USER_ID,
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
    [tasks, projects, sprints, getUserById, generateNextTaskKey, currentUser.name, showToast]
  );

  const declineTriageIssue = useCallback(
    (taskId: string, decision: 'declined' | 'duplicate', reason?: string) => {
      const target = tasks.find((t) => t.id === taskId);
      if (!target) return;
      const trimmedReason = reason?.trim();
      const label = decision === 'duplicate' ? 'Duplicate' : 'Declined';
      const entry: TaskActivityEntry = {
        id: `act-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        actorId: CURRENT_USER_ID,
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
            triagedById: CURRENT_USER_ID,
            triagedAt: 'Just now',
            triageDecision: decision,
            activityLog: [...(t.activityLog ?? []), entry],
          };
        })
      );

      if (target.reporterId) {
        const notif: InboxNotification = {
          id: `notif-dec-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          kind: 'task',
          title: `${target.key ?? 'Issue'} marked ${label}`,
          preview: trimmedReason || `Reviewed by ${currentUser.name} in Triage.`,
          actorId: CURRENT_USER_ID,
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
    [tasks, currentUser.name, showToast]
  );

  const createProject = useCallback(
    (input: { name: string; color?: string; description?: string; memberIds?: string[] }) => {
      const id = `proj-${Date.now()}`;
      const rawName = input.name.trim() || 'Untitled Project';
      const words = rawName
        .replace(/[^a-zA-Z0-9\s]/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      let baseKey =
        words.length >= 3
          ? `${words[0][0]}${words[1][0]}${words[2][0]}`
          : words.length === 2
            ? `${words[0].slice(0, 2)}${words[1][0]}`
            : rawName.replace(/[^a-zA-Z0-9]/g, '').slice(0, 3);
      baseKey = (baseKey || 'PRJ').toUpperCase().padEnd(3, 'X').slice(0, 3);
      const existingKeys = new Set(projects.map((p) => p.key));
      let uniqueKey = baseKey;
      if (existingKeys.has(uniqueKey)) {
        uniqueKey = `${baseKey.slice(0, 2)}${String((projects.length % 9) + 1)}`;
      }

      const created: TaskProject = {
        id,
        key: uniqueKey,
        name: rawName,
        color: input.color ?? '#3A5A8C',
        description: input.description?.trim() || 'Shared team project tasks and milestones.',
        leadId: CURRENT_USER_ID,
        memberIds:
          input.memberIds && input.memberIds.length > 0
            ? Array.from(new Set([CURRENT_USER_ID, ...input.memberIds]))
            : [CURRENT_USER_ID, 'u-jordan', 'u-maya'],
      };
      const initialSprint: TaskSprint = {
        id: `spr-${Date.now()}`,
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
      setTaskScope('project');
      showToast('Project created', `"${created.name}" (${created.key}) initialized with Sprint 1.`, 'success');
      return id;
    },
    [projects, showToast]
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
        id: `spr-${Date.now()}`,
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

  const toggleTaskSubtask = useCallback((taskId: string, subtaskId: string) => {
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
  }, []);

  const addTaskSubtask = useCallback((taskId: string, title: string) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id !== taskId) return t;
        return {
          ...t,
          subtasks: [
            ...(t.subtasks ?? []),
            { id: `sub-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, title: trimmed, done: false },
          ],
        };
      })
    );
  }, []);

  const addTaskComment = useCallback((taskId: string, content: string) => {
    const trimmed = content.trim();
    if (!trimmed) return;
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id !== taskId) return t;
        return {
          ...t,
          comments: [
            ...(t.comments ?? []),
            {
              id: `cmt-${Date.now()}`,
              authorId: CURRENT_USER_ID,
              content: trimmed,
              timestamp: `Today ${nowTimeStr()}`,
            },
          ],
        };
      })
    );
  }, []);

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
      const existing = channels.find((c) => c.kind === 'dm' && c.dmUserId === userId);
      if (existing) {
        setActiveChannelId(existing.id);
        setAppMode('prototype');
        setActiveModuleState('chat');
        setStartDmOpen(false);
        return;
      }
      const user = getUserById(userId);
      const newChId = `dm-${userId}`;
      const newCh: ChatChannel = {
        id: newChId,
        name: user.name,
        kind: 'dm',
        unread: 0,
        description: `Direct message with ${user.name} (${user.role})`,
        memberIds: [CURRENT_USER_ID, userId],
        dmUserId: userId,
      };
      setChannels((prev) => [newCh, ...prev]);
      setActiveChannelIdState(newChId);
      setAppMode('prototype');
      setActiveModuleState('chat');
      setStartDmOpen(false);
    },
    [channels, getUserById, setActiveChannelId]
  );

  // Mail Actions
  const setMailFolder = useCallback(
    (folder: MailFolder) => {
      setMailFolderState(folder);
      const matching = emails.filter((e) => (folder === 'starred' ? e.starred : e.folder === folder));
      setActiveEmailIdState(matching[0]?.id ?? null);
    },
    [emails]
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

      const created: EmailMessage = {
        id: `mail-${Date.now()}`,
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
      setEmails((prev) => [created, ...prev]);
      setComposeMailOpen(false);
      setComposeMailTo('');
      setComposeMailSubject('');
      setMailFolderState('sent');
      setActiveEmailIdState(created.id);
      toast.success('Email sent', { description: `Delivered to ${to} via Achilles Mail.` });
    },
    [currentUser.email, currentUser.name]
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
              id: `mr-${Date.now()}`,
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
    [emails, addTask, setActiveModule]
  );

  const shareEmailToChat = useCallback(
    (emailId: string) => {
      const target = emails.find((e) => e.id === emailId);
      if (!target) return;
      const channelId = 'ch-product';
      const msg: ChatMessage = {
        id: `msg-mail-${Date.now()}`,
        channelId,
        senderId: CURRENT_USER_ID,
        timestamp: nowTimeStr(),
        content: `Forwarded from Mail — **${target.subject}** (${target.fromName} <${target.fromEmail}>):\n"${target.preview}"`,
      };
      setMessages((prev) => [...prev, msg]);
      setActiveChannelIdState(channelId);
      setAppMode('prototype');
      setActiveModuleState('chat');
      toast.success('Shared to #product', {
        description: 'Email context posted for team discussion.',
      });
    },
    [emails]
  );

  const toggleCalendarLayer = useCallback((layer: CalendarLayer) => {
    setCalendarLayers((prev) => ({ ...prev, [layer]: !prev[layer] }));
  }, []);

  const addCalendarEvent = useCallback(
    (ev: Omit<CalendarEvent, 'id'>) => {
      const created: CalendarEvent = { ...ev, id: `ev-${Date.now()}` };
      setCalendarEvents((prev) => [...prev, created]);
      showToast('Calendar event scheduled', `${ev.title} added to Work Week.`, 'ai');
    },
    [showToast]
  );

  const pushMeetingActionToTasks = useCallback(
    (meetingId: string, actionItemId: string) => {
      const mtg = meetings.find((m) => m.id === meetingId);
      const item = mtg?.actionItems.find((a) => a.id === actionItemId);
      if (!mtg || !item) return;
      if (item.pushedTaskId) {
        showToast('Already in My Tasks', 'This meeting action item is already synced.', 'info');
        return;
      }
      const taskId = addTask({
        title: item.title,
        dueDate: normalizeTaskDate(item.dueDate) || addDaysIso(WORKSPACE_TODAY_ISO, 1),
        priority: 'high',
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
    [meetings, addTask, showToast]
  );

  const openWorkspaceAsset = useCallback((assetId: string) => {
    setAppMode('prototype');
    setActiveModuleState('workspace');
    setActiveAssetId(assetId);
  }, []);

  const openBaseTemplateModal = useCallback(() => {
    setBaseTemplateModalOpen(true);
  }, []);

  const createBaseFromTemplate = useCallback(
    (template: BaseTemplateId, customTitle?: string) => {
      const templateMeta: Record<BaseTemplateId, { title: string; desc: string }> = {
        blank: {
          title: 'Untitled Base',
          desc: 'Custom relational table with Grid, Kanban, Dashboard, and Automation views.',
        },
        project: {
          title: 'Project Tracker',
          desc: 'Track milestones, owners, priorities, and delivery status across teams.',
        },
        crm: {
          title: 'Sales CRM',
          desc: 'Manage customer leads, deal value, and next steps from one Base.',
        },
        issues: {
          title: 'Issue Tracker',
          desc: 'Log bugs and feature requests with triage status and owner assignments.',
        },
      };

      const meta = templateMeta[template];
      const id = `asset-base-${Date.now()}`;
      const created: WorkspaceAsset = {
        id,
        title: customTitle?.trim() || meta.title,
        type: 'base',
        folder: 'My Drive',
        driveSection: 'my-drive',
        ownerId: CURRENT_USER_ID,
        updatedAt: 'Just now',
        starred: false,
        linkAccess: 'org',
        disableDownload: false,
        guests: [],
        description: meta.desc,
      };
      const seededRows = buildTemplateRecords(template, id);
      setAssets((prev) => [created, ...prev]);
      setBaseRecords((prev) => [...seededRows, ...prev]);
      setBaseTemplateModalOpen(false);
      setAppMode('prototype');
      setActiveModuleState('workspace');
      setActiveAssetId(id);
      showToast('Created new Base', `"${created.title}" opened in Workspace.`, 'success');
    },
    [showToast]
  );

  const createWorkspaceAsset = useCallback(
    (
      type: WorkspaceAssetType,
      customTitle?: string,
      options?: { backingBaseId?: string; skipToast?: boolean }
    ) => {
      if (type === 'base') {
        createBaseFromTemplate('blank', customTitle);
        return;
      }

      const defaults: Record<Exclude<WorkspaceAssetType, 'base'>, { title: string; desc: string }> = {
        doc: { title: 'Untitled Document', desc: 'Collaborative document with inline comments and live embeds.' },
        sheet: { title: 'Untitled Spreadsheet', desc: 'Spreadsheet workbook with formulas and .xlsx export.' },
        slide: { title: 'Untitled Presentation', desc: 'Slide deck with live KPI widgets and presenter mode.' },
        form: { title: 'Untitled Form', desc: 'Shareable form writing responses directly into Base.' },
      };
      const meta = defaults[type];
      const id = `asset-${type}-${Date.now()}`;
      const created: WorkspaceAsset = {
        id,
        title: customTitle ?? meta.title,
        type,
        folder: 'My Drive',
        driveSection: 'my-drive',
        ownerId: CURRENT_USER_ID,
        updatedAt: 'Just now',
        starred: false,
        linkAccess: 'org',
        disableDownload: false,
        guests: [],
        description: meta.desc,
        backingBaseId: type === 'form' ? (options?.backingBaseId ?? 'asset-base-2') : undefined,
      };
      setAssets((prev) => [created, ...prev]);
      setAppMode('prototype');
      setActiveModuleState('workspace');
      setActiveAssetId(id);
      if (!options?.skipToast) {
        showToast(`Created new ${type.toUpperCase()}`, `"${created.title}" opened in Workspace.`, 'success');
      }
    },
    [createBaseFromTemplate, showToast]
  );

  const toggleStarAsset = useCallback((assetId: string) => {
    setAssets((prev) => prev.map((a) => (a.id === assetId ? { ...a, starred: !a.starred } : a)));
  }, []);

  const updateAssetSharing = useCallback(
    (assetId: string, patch: Partial<Pick<WorkspaceAsset, 'linkAccess' | 'disableDownload' | 'linkExpiryDays'>>) => {
      setAssets((prev) => prev.map((a) => (a.id === assetId ? { ...a, ...patch } : a)));
      const target = assets.find((a) => a.id === assetId);
      appendAudit(
        'PERMISSION',
        'SHARING_POLICY_UPDATED',
        target?.title ?? assetId,
        `Updated sharing settings (${Object.keys(patch).join(', ')}).`,
        'ALLOWED'
      );
    },
    [assets, appendAudit]
  );

  const addGuestToAsset = useCallback(
    (assetId: string, guest: SharedGuest) => {
      setAssets((prev) =>
        prev.map((a) =>
          a.id === assetId
            ? { ...a, guests: [...a.guests.filter((g) => g.email !== guest.email), guest] }
            : a
        )
      );
      const target = assets.find((a) => a.id === assetId);
      appendAudit(
        'PERMISSION',
        'GUEST_ACCESS_INVITED',
        target?.title ?? assetId,
        `Granted ${guest.role} access to ${guest.email}.`,
        'ALLOWED'
      );
      showToast('Guest invited', `${guest.email} granted ${guest.role} access.`, 'success');
    },
    [assets, appendAudit, showToast]
  );

  const updateBaseRecordStage = useCallback((recordId: string, stage: BaseStage) => {
    setBaseRecords((prev) => prev.map((r) => (r.id === recordId ? { ...r, stage } : r)));
  }, []);

  const runAiFillOnBase = useCallback(
    (tableId: string) => {
      const summaries: Record<string, string> = {
        'rec-2': 'Ready for editorial sign-off; pair with Customer Feedback Survey link.',
        'rec-3': 'On track for beta cohort; David completing final responsive UI checks.',
        'rec-5': 'Scoped for late Q4; tracks active team usage across Workspace.',
        'fb-2': 'High priority for Finance monthly close; target release next week.',
        'fb-3': 'Positive signal (5/5) · Shortcut Cmd+K rated top productivity improvement.',
      };
      const targetAsset = assets.find((a) => a.id === tableId);
      setBaseRecords((prev) =>
        prev.map((r) => {
          if (r.tableId !== tableId || r.aiFilled) return r;
          return {
            ...r,
            aiFilled: true,
            aiFieldSummary:
              summaries[r.id] ?? `Copilot triaged (${r.priority}) · Ready for ${r.department} review.`,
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
    [assets, appendAudit, showToast]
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
      const id = `rec-${Date.now()}`;
      const rec: BaseRecord = {
        id,
        tableId,
        title,
        accountId: options?.accountId,
        ownerId: options?.ownerId ?? CURRENT_USER_ID,
        department,
        stage: options?.stage ?? 'Backlog',
        priority: options?.priority ?? 'P1',
        budget: options?.budget ?? 0,
        targetDate: options?.targetDate ?? '2026-12-20',
        score: tableId === 'asset-base-2' ? 5 : undefined,
        notes: options?.notes?.trim() || 'Created interactively in Base.',
        aiFieldSummary: '',
        aiFilled: false,
      };
      setBaseRecords((prev) => (options?.position === 'end' ? [...prev, rec] : [rec, ...prev]));
      showToast('Record added to Base', `"${title}" saved to table.`, 'success');
      return id;
    },
    [showToast]
  );

  const updateBaseRecord = useCallback((recordId: string, patch: Partial<Omit<BaseRecord, 'id'>>) => {
    setBaseRecords((prev) => prev.map((r) => (r.id === recordId ? { ...r, ...patch } : r)));
  }, []);

  const deleteBaseRecords = useCallback(
    (recordIds: string[]) => {
      if (recordIds.length === 0) return;
      const idSet = new Set(recordIds);
      setBaseRecords((prev) => prev.filter((r) => !idSet.has(r.id)));
      showToast(
        recordIds.length === 1 ? 'Record deleted' : `${recordIds.length} records deleted`,
        'Removed from Base table.',
        'info'
      );
    },
    [showToast]
  );

  const addBaseCustomField = useCallback(
    (
      baseAssetId: string,
      name: string,
      type: BaseCustomFieldDef['type'],
      options?: string[]
    ) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      const cleanedOptions =
        type === 'select'
          ? options && options.length > 0
            ? options
            : ['Option 1', 'Option 2', 'Option 3']
          : undefined;
      const field: BaseCustomFieldDef = {
        id: `cf-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        baseAssetId,
        name: trimmed,
        type,
        options: cleanedOptions,
      };
      setBaseCustomFields((prev) => [...prev, field]);
      showToast('Field added', `"${trimmed}" (${type}) added to table.`, 'success');
    },
    [showToast]
  );

  const updateBaseRecordCustomField = useCallback(
    (recordId: string, fieldId: string, value: string) => {
      setBaseRecords((prev) =>
        prev.map((r) =>
          r.id === recordId
            ? { ...r, customFields: { ...(r.customFields ?? {}), [fieldId]: value } }
            : r
        )
      );
    },
    []
  );

  const addBaseCustomTable = useCallback(
    (baseAssetId: string, name: string): BaseCustomTable | null => {
      const trimmed = name.trim();
      if (!trimmed) return null;
      const tableId = `btbl-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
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
            id: `ctrow-${Date.now()}-1`,
            values: {
              title: `First ${trimmed} item`,
              status: 'To Do',
              owner: 'Alex Morgan',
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
    [showToast]
  );

  const addBaseCustomTableRow = useCallback((tableId: string, initialTitle?: string) => {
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
              id: `ctrow-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
              values,
            },
          ],
        };
      })
    );
  }, []);

  const updateBaseCustomTableCell = useCallback(
    (tableId: string, rowId: string, colKey: string, value: string) => {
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
    []
  );

  const deleteBaseCustomTableRows = useCallback((tableId: string, rowIds: string[]) => {
    if (rowIds.length === 0) return;
    const idSet = new Set(rowIds);
    setBaseCustomTables((prev) =>
      prev.map((tbl) =>
        tbl.id === tableId
          ? { ...tbl, rows: tbl.rows.filter((row) => !idSet.has(row.id)) }
          : tbl
      )
    );
  }, []);

  const addBaseCustomTableColumn = useCallback(
    (
      tableId: string,
      label: string,
      type: BaseCustomTableColumn['type'],
      options?: string[]
    ) => {
      const trimmed = label.trim();
      if (!trimmed) return;
      const colKey = `col_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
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
    [showToast]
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
      const id = `acc-${Date.now()}`;
      const account: BaseAccount = {
        id,
        baseAssetId: input.baseAssetId,
        name: input.name.trim() || 'New Account',
        segment: input.segment ?? 'Mid-Market',
        arr: input.arr ?? 48000,
        ownerId: input.ownerId ?? CURRENT_USER_ID,
        health: input.health ?? 'Healthy',
        region: input.region ?? 'North America',
      };
      setBaseAccounts((prev) => [account, ...prev]);
      showToast('Account added', `"${account.name}" linked to Base.`, 'success');
      return id;
    },
    [showToast]
  );

  const updateBaseAccountHealth = useCallback((accountId: string, health: BaseAccount['health']) => {
    setBaseAccounts((prev) => prev.map((a) => (a.id === accountId ? { ...a, health } : a)));
  }, []);

  const updateBaseAccount = useCallback(
    (accountId: string, patch: Partial<Omit<BaseAccount, 'id'>>) => {
      setBaseAccounts((prev) => prev.map((a) => (a.id === accountId ? { ...a, ...patch } : a)));
    },
    []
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
      const id = `ms-${Date.now()}`;
      const milestone: BaseMilestone = {
        id,
        baseAssetId: input.baseAssetId,
        recordId: input.recordId,
        title: input.title.trim() || 'New Milestone',
        ownerId: input.ownerId ?? CURRENT_USER_ID,
        dueDate: input.dueDate ?? '2026-12-15',
        status: input.status ?? 'Planned',
      };
      setBaseMilestones((prev) => [milestone, ...prev]);
      showToast('Milestone added', `"${milestone.title}" linked to initiative.`, 'success');
      return id;
    },
    [showToast]
  );

  const updateBaseMilestoneStatus = useCallback((milestoneId: string, status: BaseMilestone['status']) => {
    setBaseMilestones((prev) => prev.map((m) => (m.id === milestoneId ? { ...m, status } : m)));
  }, []);

  const updateBaseMilestone = useCallback(
    (milestoneId: string, patch: Partial<Omit<BaseMilestone, 'id'>>) => {
      setBaseMilestones((prev) => prev.map((m) => (m.id === milestoneId ? { ...m, ...patch } : m)));
    },
    []
  );

  const createBaseAppFromPrompt = useCallback(
    (baseAssetId: string, prompt: string): BaseCustomApp => {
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
      const slug = `${normalizedName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 28)}-${Date.now().toString().slice(-4)}`;

      const created: BaseCustomApp = {
        id: `app-${Date.now()}`,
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
    [assets, showToast]
  );

  const updateBaseApp = useCallback((appId: string, patch: Partial<Omit<BaseCustomApp, 'id'>>) => {
    setBaseApps((prev) =>
      prev.map((a) => (a.id === appId ? { ...a, ...patch, updatedAt: 'Just now' } : a))
    );
  }, []);

  const toggleBaseAppPublish = useCallback(
    (appId: string) => {
      const target = baseApps.find((a) => a.id === appId);
      if (!target) return;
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
    [baseApps, showToast]
  );

  const toggleTask = useCallback(
    (taskId: string) => {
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
                    id: `act-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
                    actorId: CURRENT_USER_ID,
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
    [currentUser.name]
  );

  const decideApproval = useCallback(
    (approvalId: string, decision: 'approved' | 'rejected', note?: string) => {
      const req = approvals.find((a) => a.id === approvalId);
      if (!req) return;
      setApprovals((prev) =>
        prev.map((a) => {
          if (a.id !== approvalId) return a;
          const nextChain = a.chain.map((step) => {
            if (step.state === 'current') {
              return { ...step, state: decision, timestamp: nowTimeStr() } as const;
            }
            return step;
          });
          return {
            ...a,
            status: decision,
            decisionNote:
              note ??
              (decision === 'approved'
                ? `Approved by ${currentUser.name} — synced to Chat & Base archive.`
                : 'Rejected with feedback — requester notified in Chat.'),
            chain: nextChain,
          };
        })
      );
      appendAudit(
        'APPROVAL',
        decision === 'approved' ? 'APPROVAL_GRANTED' : 'APPROVAL_REJECTED',
        `${req.code} · ${req.title}`,
        'Status synced live across Approvals Inbox, Chat card, and Base archive.',
        'RECORDED'
      );
      showToast(
        decision === 'approved' ? `Approved ${req.code}` : `Rejected ${req.code}`,
        'Synced live across Chat action card, Approvals Inbox, and Audit Logs.',
        'success'
      );
    },
    [approvals, currentUser.name, appendAudit, showToast]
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
      setActiveModuleState(module);
      if (module === 'chat' && entityId) {
        setActiveChannelId(entityId);
      } else if (module === 'workspace') {
        setActiveAssetId(entityId ?? null);
      } else if (module === 'meetings' && entityId) {
        setActiveMeetingId(entityId);
      } else if (module === 'approvals' && entityId) {
        setSelectedApprovalId(entityId);
        setApprovalsFilter('all');
      } else if (module === 'mail' && entityId) {
        setActiveEmailId(entityId);
      } else if (module === 'tasks' && entityId) {
        const targetTask = tasks.find((t) => t.id === entityId);
        if (targetTask) {
          if (targetTask.status === 'triage') {
            setTaskScope('triage');
            setSelectedTaskId(targetTask.id);
          } else if (targetTask.status === 'declined') {
            setTaskScope('reported');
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
        }
      }
    },
    [setActiveChannelId, setActiveEmailId, tasks]
  );

  const markNotificationRead = useCallback((id: string) => {
    setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, unread: false } : n)));
  }, []);

  const markAllNotificationsRead = useCallback(() => {
    setNotifications((prev) => prev.map((n) => ({ ...n, unread: false })));
    showToast('Inbox cleared', 'All notifications marked as read.', 'info');
  }, [showToast]);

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

  const activeCopilotSession = useMemo(
    () =>
      copilotSessions.find((s) => s.id === activeCopilotSessionId) ?? copilotSessions[0],
    [copilotSessions, activeCopilotSessionId]
  );

  const copilotMessages = useMemo(
    () => activeCopilotSession?.messages ?? [],
    [activeCopilotSession]
  );

  const selectCopilotSession = useCallback((id: string) => {
    setActiveCopilotSessionId(id);
  }, []);

  const startNewCopilotSession = useCallback(() => {
    const id = `cs-${Date.now()}`;
    const fresh: CopilotSession = {
      id,
      title: 'New chat',
      updatedAt: 'Just now',
      messages: [],
    };
    setCopilotSessions((prev) => [fresh, ...prev]);
    setActiveCopilotSessionId(id);
  }, []);

  const deleteCopilotSession = useCallback(
    (id: string) => {
      setCopilotSessions((prev) => {
        const remaining = prev.filter((s) => s.id !== id);
        if (remaining.length === 0) {
          const fallback: CopilotSession = {
            id: `cs-${Date.now()}`,
            title: 'New chat',
            updatedAt: 'Just now',
            messages: [],
          };
          setActiveCopilotSessionId(fallback.id);
          return [fallback];
        }
        if (activeCopilotSessionId === id) {
          setActiveCopilotSessionId(remaining[0].id);
        }
        return remaining;
      });
    },
    [activeCopilotSessionId]
  );

  const sendCopilotPrompt = useCallback(
    (prompt: string) => {
      const trimmed = prompt.trim();
      if (!trimmed) return;
      const userMsg: CopilotMessage = {
        id: `cp-u-${Date.now()}`,
        role: 'user',
        timestamp: nowTimeStr(),
        content: trimmed,
      };
      const lower = trimmed.toLowerCase();
      let reply: CopilotMessage;

      if (lower.includes('schedule') || lower.includes('calendar') || lower.includes('slot') || lower.includes('meeting')) {
        reply = {
          id: `cp-a-${Date.now() + 1}`,
          role: 'assistant',
          timestamp: nowTimeStr(),
          content:
            'I checked calendar availability across **Jordan Lee**, **Maya Patel**, and **Chris Walker**. The best conflict-free 45-minute window is **Thursday at 11:00** in **Meeting Room A**.',
          citations: [
            { label: 'Work Week Calendar', module: 'calendar' },
            { label: 'Q4 Product Launch Plan', module: 'workspace', entityId: 'asset-doc-1' },
          ],
          actionProposal: {
            id: `act-${Date.now()}`,
            kind: 'schedule_meeting',
            label: 'Confirm & Schedule Meeting',
            description: 'Thu 11:00–12:00 · Q4 Launch & Budget Check-in (with Jordan, Maya, Chris)',
            payload: {
              title: 'Copilot Sync: Q4 Launch Check-in',
              dayIndex: 3,
              startHour: 11,
            },
          },
        };
      } else if (lower.includes('email') || lower.includes('mail') || lower.includes('taylor') || lower.includes('deck')) {
        reply = {
          id: `cp-a-${Date.now() + 1}`,
          role: 'assistant',
          timestamp: nowTimeStr(),
          content:
            '**Email Thread Digest:**\n1. **Taylor Scott (Northstar Studio)** left cover layout comments on the **Q4 Team Kickoff Deck**.\n2. **Maya Patel** confirmed she will review the slide comments after today’s Weekly Product Sync.\n3. Recommended action: finalize the launch headline before **Thursday 17:00**.',
          citations: [
            { label: 'Kickoff Deck Email', module: 'mail', entityId: 'mail-1' },
            { label: 'Q4 Team Kickoff Deck', module: 'workspace', entityId: 'asset-slide-1' },
          ],
          actionProposal: {
            id: `act-${Date.now()}`,
            kind: 'create_task',
            label: 'Confirm & Create Task',
            description: 'Finalize Q4 kickoff deck headline with Taylor Scott (Due Dec 3)',
            payload: {
              title: 'Finalize Q4 kickoff deck headline with Northstar Studio',
              dueDate: addDaysIso(WORKSPACE_TODAY_ISO, 2),
            },
          },
        };
      } else if (lower.includes('summar') || lower.includes('chat') || lower.includes('thread') || lower.includes('product')) {
        reply = {
          id: `cp-a-${Date.now() + 1}`,
          role: 'assistant',
          timestamp: nowTimeStr(),
          content:
            '**Thread Summary (`#product`):**\n1. **Maya Patel** shared the updated **Q4 Team Kickoff Deck** with live roadmap numbers.\n2. **Jordan Lee** added engineering milestones to **Q4 Product Launch Plan**.\n3. **David Kim** requested approval for a **New 27" Monitor ($450)**.\n4. **Chris Walker** confirmed **Customer Feedback Survey** responses are syncing into Base.',
          citations: [
            { label: '#product', module: 'chat', entityId: 'ch-product' },
            { label: 'Q4 Team Kickoff Deck', module: 'workspace', entityId: 'asset-slide-1' },
            { label: 'APR-2026-041', module: 'approvals', entityId: 'apr-1' },
          ],
          actionProposal: {
            id: `act-${Date.now()}`,
            kind: 'create_task',
            label: 'Confirm & Create Task',
            description: 'Review Q4 Product Launch Plan & monitor approval (Due Today)',
            payload: {
              title: 'Review Q4 Product Launch Plan & pending monitor approval',
              dueDate: WORKSPACE_TODAY_ISO,
            },
          },
        };
      } else if (lower.includes('formula') || lower.includes('sheet') || lower.includes('cost') || lower.includes('budget')) {
        reply = {
          id: `cp-a-${Date.now() + 1}`,
          role: 'assistant',
          timestamp: nowTimeStr(),
          content:
            'Based on **Q4 Marketing Budget**, total planned budget is **$24,500** with **$18,200** spent so far (**$6,300 remaining**).\n\nSuggested formula for budget variance:\n`=(B7-C7)/B7`',
          citations: [
            { label: 'Q4 Marketing Budget', module: 'workspace', entityId: 'asset-sheet-1' },
            { label: 'Product Roadmap', module: 'workspace', entityId: 'asset-base-1' },
          ],
        };
      } else {
        reply = {
          id: `cp-a-${Date.now() + 1}`,
          role: 'assistant',
          timestamp: nowTimeStr(),
          content:
            `I checked your accessible workspace files, chats, and meetings. Across your active projects, Q4 Launch initiatives are on track and **${approvals.filter((a) => a.status === 'pending').length} approval(s)** are awaiting your review.`,
          citations: [
            { label: 'Q4 Product Launch Plan', module: 'workspace', entityId: 'asset-doc-1' },
            { label: 'Product Roadmap', module: 'workspace', entityId: 'asset-base-1' },
            { label: 'Weekly Product Sync', module: 'meetings', entityId: 'mtg-1' },
          ],
          actionProposal: {
            id: `act-${Date.now()}`,
            kind: 'create_task',
            label: 'Confirm & Create Task',
            description: `Follow up on "${trimmed.slice(0, 46)}" in My Tasks`,
            payload: {
              title: `Follow up: ${trimmed.slice(0, 64)}`,
              dueDate: addDaysIso(WORKSPACE_TODAY_ISO, 1),
            },
          },
        };
      }

      const targetSessionId = activeCopilotSession?.id ?? activeCopilotSessionId;
      const autoTitle = trimmed.length > 36 ? `${trimmed.slice(0, 36).trim()}…` : trimmed;

      setCopilotSessions((prev) =>
        prev.map((session) => {
          if (session.id !== targetSessionId) return session;
          const shouldRename = session.messages.length === 0 || session.title === 'New chat';
          return {
            ...session,
            title: shouldRename ? autoTitle : session.title,
            updatedAt: 'Just now',
            messages: [...session.messages, userMsg, reply],
          };
        })
      );

      appendAudit(
        'AI_RAG',
        'COPILOT_PROMPT_EXECUTED',
        `Context: ${activeModule}`,
        `Copilot response generated; prompt length ${trimmed.length} chars.`,
        'ALLOWED'
      );
    },
    [approvals, activeModule, activeCopilotSession, activeCopilotSessionId, appendAudit]
  );

  const confirmCopilotAction = useCallback(
    (messageId: string) => {
      const target = copilotMessages.find((m) => m.id === messageId);
      const proposal = target?.actionProposal;
      if (!proposal || proposal.confirmed) return;

      if (proposal.kind === 'create_task') {
        addTask({
          title: proposal.payload.title,
          dueDate: normalizeTaskDate(proposal.payload.dueDate) || WORKSPACE_TODAY_ISO,
          priority: 'high',
          sourceType: 'personal',
          sourceLabel: 'Copilot Action',
          sourceModule: activeModule,
        });
        showToast('Task created via Copilot', proposal.payload.title, 'ai');
      } else if (proposal.kind === 'schedule_meeting') {
        addCalendarEvent({
          title: proposal.payload.title,
          layer: 'team',
          dayIndex: proposal.payload.dayIndex ?? 3,
          startHour: proposal.payload.startHour ?? 11,
          durationHours: 1,
          location: 'Meeting Room A · Auto-booked',
          attendeeIds: ['u-alex', 'u-jordan', 'u-maya', 'u-chris'],
          color: 'sky',
          isAiScheduled: true,
        });
      }

      const targetSessionId = activeCopilotSession?.id ?? activeCopilotSessionId;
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
    [
      copilotMessages,
      activeCopilotSession,
      activeCopilotSessionId,
      addTask,
      addCalendarEvent,
      activeModule,
      showToast,
    ]
  );

  const summarizeActiveChatThread = useCallback(() => {
    setCopilotOpen(true);
    const ch = channels.find((c) => c.id === activeChannelId);
    sendCopilotPrompt(
      `Summarize active thread in ${ch ? (ch.kind === 'channel' ? `#${ch.name}` : ch.name) : 'Chat'} and extract next action`
    );
  }, [channels, activeChannelId, sendCopilotPrompt]);

  const pendingApprovalsCount = useMemo(
    () => approvals.filter((a) => a.status === 'pending').length,
    [approvals]
  );
  const openTasksCount = useMemo(
    () =>
      tasks.filter(
        (t) =>
          !t.completed &&
          t.issueType !== 'epic' &&
          t.status !== 'triage' &&
          t.status !== 'declined' &&
          t.assigneeId === CURRENT_USER_ID
      ).length,
    [tasks]
  );
  const unreadChatCount = useMemo(() => channels.reduce((sum, c) => sum + c.unread, 0), [channels]);
  const unreadMailCount = useMemo(
    () => emails.filter((e) => e.folder === 'inbox' && e.unread).length,
    [emails]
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
    navExpanded,
    setNavExpanded,
    toggleNavExpanded,
    sidebarOpen,
    setSidebarOpen,
    copilotOpen,
    setCopilotOpen,
    searchOpen,
    setSearchOpen,
    currentUser,
    users,
    setCurrentUserStatus,
    getUserById,
    departments: SEED_DEPARTMENTS,
    groups: SEED_GROUPS,
    externalContacts: SEED_EXTERNAL_CONTACTS,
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
    addCalendarEvent,
    secondaryTimezone,
    setSecondaryTimezone,
    meetings,
    activeMeetingId,
    setActiveMeetingId,
    pushMeetingActionToTasks,
    assets,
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
    baseTemplateModalOpen,
    setBaseTemplateModalOpen,
    openBaseTemplateModal,
    createBaseFromTemplate,
    updateBaseRecordStage,
    runAiFillOnBase,
    addBaseRecord,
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
    addTask,
    reportIssue,
    acceptTriageIssue,
    declineTriageIssue,
    approvals,
    approvalsFilter,
    setApprovalsFilter,
    selectedApprovalId,
    setSelectedApprovalId,
    decideApproval,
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
    selectCopilotSession,
    startNewCopilotSession,
    deleteCopilotSession,
    copilotMessages,
    sendCopilotPrompt,
    confirmCopilotAction,
    summarizeActiveChatThread,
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
