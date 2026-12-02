export type AppMode = 'prototype' | 'docs';

export type ModuleId =
  | 'home'
  | 'agents'
  | 'chat'
  | 'calendar'
  | 'meetings'
  | 'workspace'
  | 'tasks'
  | 'approvals'
  | 'contacts'
  | 'mail'
  | 'admin';

export type PresenceStatus = 'available' | 'in_meeting' | 'busy' | 'ooo';

export type OrgRole = 'owner' | 'admin' | 'member' | 'guest';

export type SpaceAccessLevel = 'view' | 'edit';

export type SpaceCreationPolicy = 'admins_only' | 'admins_and_leads' | 'all_members';

export interface UserProfile {
  id: string;
  name: string;
  initials: string;
  role: string;
  orgRole: OrgRole;
  departmentId: string;
  departmentName: string;
  email: string;
  timezone: string;
  workingHours: string;
  status: PresenceStatus;
  managerId?: string;
  avatarColor: string;
}

export interface DepartmentNode {
  id: string;
  name: string;
  headId: string;
  parentId?: string;
  memberCount: number;
}

export interface UserGroup {
  id: string;
  name: string;
  handle: string;
  description: string;
  memberIds: string[];
}

export interface Team {
  id: string;
  name: string;
  handle: string; // e.g. 'product', 'engineering', 'design', 'finance'
  description: string;
  leadId: string;
  memberIds: string[];
  defaultSpaceId?: string;
}

export type SpaceVisibility = 'company' | 'team' | 'private';

export interface WorkspaceSpace {
  id: string;
  name: string;
  description: string;
  visibility: SpaceVisibility;
  defaultAccess: SpaceAccessLevel;
  teamId?: string;
  managerIds: string[];
  memberIds?: string[];
  icon: 'book' | 'layers' | 'briefcase' | 'megaphone' | 'users' | 'lock';
}

export interface CreateTeamInput {
  name: string;
  handle: string;
  description: string;
  leadId: string;
  memberIds?: string[];
  autoCreateSpace?: boolean;
}

export interface UpdateTeamInput {
  name?: string;
  handle?: string;
  description?: string;
  leadId?: string;
  memberIds?: string[];
  defaultSpaceId?: string | null;
}

export interface CreateSpaceInput {
  name: string;
  description: string;
  visibility: SpaceVisibility;
  defaultAccess?: SpaceAccessLevel;
  teamId?: string;
  managerIds?: string[];
  memberIds?: string[];
  icon?: WorkspaceSpace['icon'];
}

export interface UpdateSpaceInput {
  name?: string;
  description?: string;
  visibility?: SpaceVisibility;
  defaultAccess?: SpaceAccessLevel;
  teamId?: string | null;
  managerIds?: string[];
  memberIds?: string[];
  icon?: WorkspaceSpace['icon'];
}

export interface ExternalContact {
  id: string;
  name: string;
  company: string;
  email: string;
  role: string;
  sharedAssetsCount: number;
}

export type WorkspaceAssetType = 'doc' | 'sheet' | 'slide' | 'form' | 'base';

export type DriveSection = 'all' | 'starred' | 'my-drive' | 'shared-with-me' | 'shared-drives' | 'wiki';

export interface SharedGuest {
  email: string;
  name: string;
  role: 'Viewer' | 'Commenter' | 'Editor';
  external: boolean;
}

export interface CompanyHoliday {
  id: string;
  date: string; // YYYY-MM-DD
  name: string;
  kind: 'public' | 'company';
}

export interface OrganizationCalendarSettings {
  workingDays: number[]; // JS weekday 0=Sun..6=Sat (e.g., [1,2,3,4,5])
  workStartHour: number; // e.g., 9
  workEndHour: number; // e.g., 18
  weekStartsOn: 0 | 1; // 1 = Monday, 0 = Sunday
  holidays: CompanyHoliday[];
}

export interface WorkspaceOrganization {
  id: string;
  name: string;
  domain: string;
  appBaseUrl: string;
  webBaseUrl: string;
  monogram: string;
  calendarSettings: OrganizationCalendarSettings;
}

export interface WorkspaceAsset {
  id: string;
  title: string;
  type: WorkspaceAssetType;
  folder: string;
  driveSection: 'my-drive' | 'shared-with-me' | 'shared-drives';
  spaceId?: string;
  wikiSpace?: string;
  ownerId: string;
  updatedAt: string;
  starred: boolean;
  aiExcluded?: boolean;
  linkAccess: 'private' | 'org' | 'guest';
  disableDownload: boolean;
  linkExpiryDays?: number;
  guests: SharedGuest[];
  description: string;
  badge?: string;
  backingBaseId?: string;
  embeddedBaseId?: string;
  templateKind?: 'budget' | 'roadmap' | 'feedback';
  projectIds?: string[];
  sheetCells?: Record<string, string>;
}

export interface ChatLinkPreview {
  assetId: string;
  title: string;
  type: WorkspaceAssetType;
  ownerName: string;
  updatedAt: string;
}

export interface ChatMessage {
  id: string;
  channelId: string;
  senderId: string;
  senderAgentId?: string;
  timestamp: string;
  content: string;
  urgent?: boolean;
  isSystem?: boolean;
  reactions?: { emoji: string; count: number; reacted?: boolean }[];
  linkPreview?: ChatLinkPreview;
  approvalId?: string;
  convertedTaskId?: string;
  threadReplies?: number;
  citations?: CopilotCitation[];
  proposedAction?: CopilotActionProposal;
  rbacFilterNotice?: string;
}

export interface ChatChannel {
  id: string;
  name: string;
  kind: 'channel' | 'dm';
  private?: boolean;
  deptSynced?: boolean;
  unreadByUser: Record<string, number>;
  description: string;
  memberIds: string[];
  dmUserId?: string;
  pinnedAssetId?: string;
  agentIds?: string[];
  agentDmId?: string;
}

export type CalendarLayer = 'personal' | 'team' | 'rooms';

export type CalendarViewMode = 'day' | 'week' | 'month' | 'rooms';

export interface MeetingRoom {
  id: string;
  name: string;
  floor: string;
  capacity: number;
  equipment: string[];
  color: 'blue' | 'emerald' | 'amber' | 'sky';
  approvalRequired?: boolean;
  notes?: string;
}

export interface CalendarEvent {
  id: string;
  title: string;
  layer: CalendarLayer;
  date: string; // ISO YYYY-MM-DD
  /** @deprecated Temporary compatibility field for Wave 2 UI files; prefer date. */
  dayIndex: number; // 0=Mon .. 6=Sun
  startHour: number; // e.g. 9.5 = 09:30
  durationHours: number;
  location?: string;
  roomId?: string;
  meetingId?: string;
  agendaDocId?: string;
  attendeeIds: string[];
  color: 'blue' | 'emerald' | 'amber' | 'sky';
  isAiScheduled?: boolean;
}

export interface TranscriptEntry {
  id: string;
  speakerId: string;
  timestamp: string;
  text: string;
}

export interface MeetingActionItem {
  id: string;
  title: string;
  assigneeId: string;
  dueDate: string;
  pushedTaskId?: string;
}

export interface MeetingRecord {
  id: string;
  title: string;
  status: 'live' | 'recorded' | 'upcoming';
  timeLabel: string;
  hostId: string;
  participantIds: string[];
  duration: string;
  linkedAssetId?: string;
  projectId?: string;
  transcript: TranscriptEntry[];
  executiveSummary: string;
  keyDecisions: string[];
  actionItems: MeetingActionItem[];
}

export type TaskSourceType = 'personal' | 'chat' | 'meetings' | 'docs' | 'base' | 'mail';

export type TaskStatus = 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'declined';

export type TaskIssueType = 'epic' | 'story' | 'task' | 'bug';

export type TaskPriority = 'urgent' | 'high' | 'medium' | 'low';

export interface TaskSubtask {
  id: string;
  title: string;
  done: boolean;
}

export interface TaskComment {
  id: string;
  authorId: string;
  content: string;
  timestamp: string;
}

export interface TaskActivityEntry {
  id: string;
  actorId: string;
  text: string;
  timestamp: string;
}

export interface TaskSprint {
  id: string;
  projectId: string;
  name: string;
  goal: string;
  startDate: string;
  endDate: string;
  status: 'active' | 'planned' | 'completed';
}

export type ProjectVisibility = 'company' | 'team' | 'private';

export interface TaskProject {
  id: string;
  key: string;
  name: string;
  color: string;
  description: string;
  leadId: string;
  memberIds: string[];
  ownerTeamId?: string;
  visibility: ProjectVisibility;
  defaultSpaceId?: string;
  status?: 'active' | 'archived';
}

export type Project = TaskProject;

export interface CreateProjectInput {
  name: string;
  key?: string;
  description?: string;
  color?: string;
  ownerTeamId?: string;
  visibility?: ProjectVisibility;
  defaultSpaceId?: string;
  memberIds?: string[];
}

export interface UpdateProjectInput {
  name?: string;
  key?: string;
  description?: string;
  color?: string;
  ownerTeamId?: string;
  visibility?: ProjectVisibility;
  defaultSpaceId?: string;
  memberIds?: string[];
  leadId?: string;
  status?: 'active' | 'archived';
}

export interface TaskItem {
  id: string;
  key?: string;
  issueType?: TaskIssueType;
  title: string;
  completed: boolean;
  status: TaskStatus;
  dueDate: string;
  startDate?: string;
  bucket: 'today' | 'upcoming' | 'overdue';
  priority: TaskPriority;
  storyPoints?: number;
  labels?: string[];
  sprintId?: string;
  epicId?: string;
  reporterId?: string;
  blockedByKey?: string;
  subtasks?: TaskSubtask[];
  comments?: TaskComment[];
  sourceType: TaskSourceType;
  sourceLabel: string;
  sourceModule: ModuleId;
  sourceEntityId?: string;
  assigneeId: string;
  projectId?: string;
  notes?: string;
  triagedById?: string;
  triagedAt?: string;
  triageDecision?: 'pending' | 'accepted' | 'declined' | 'duplicate';
  stepsToReproduce?: string;
  environment?: string;
  reportedAt?: string;
  activityLog?: TaskActivityEntry[];
}

export type ApprovalStatus = 'pending' | 'approved' | 'rejected';

export interface ApprovalChainStep {
  approverId: string;
  roleLabel: string;
  state: 'approved' | 'current' | 'waiting' | 'rejected';
  timestamp?: string;
}

export interface ApprovalRequest {
  id: string;
  code: string;
  title: string;
  category:
    | 'Purchase Request'
    | 'System Access'
    | 'Expense Claim'
    | 'Leave Request'
    | 'Expense'
    | 'Equipment'
    | 'Travel'
    | 'Vendor'
    | 'Leave';
  requesterId: string;
  amount?: string;
  summary: string;
  submittedAt: string;
  status: ApprovalStatus;
  chain: ApprovalChainStep[];
  chatChannelId: string;
  baseRecordId?: string;
  archiveBaseId?: string;
  decisionNote?: string;
}

export type BaseStage = 'Backlog' | 'In Progress' | 'Review' | 'Done';

export type BaseTemplateId = 'blank' | 'project' | 'crm' | 'issues';

export interface BaseRecord {
  id: string;
  tableId: string;
  title: string;
  accountId?: string;
  ownerId: string;
  department: string;
  stage: BaseStage;
  priority: 'P0' | 'P1' | 'P2';
  budget: number;
  targetDate: string;
  score?: number;
  notes: string;
  aiFieldSummary: string;
  aiFilled: boolean;
  customFields?: Record<string, string>;
}

export interface BaseCustomFieldDef {
  id: string;
  baseAssetId: string;
  name: string;
  type: 'text' | 'number' | 'select';
  options?: string[];
}

export type BaseViewMode = 'table' | 'board' | 'dashboard' | 'schema' | 'automations' | 'apps';

export interface BaseCustomTableColumn {
  key: string;
  label: string;
  type: 'text' | 'select' | 'number' | 'date';
  options?: string[];
}

export interface BaseCustomTableRow {
  id: string;
  values: Record<string, string>;
}

export interface BaseCustomTable {
  id: string;
  baseAssetId: string;
  name: string;
  columns: BaseCustomTableColumn[];
  rows: BaseCustomTableRow[];
}

export interface BaseAccount {
  id: string;
  baseAssetId: string;
  name: string;
  segment: 'Enterprise' | 'Mid-Market' | 'Startup';
  arr: number;
  ownerId: string;
  health: 'Healthy' | 'At Risk' | 'Expanding';
  region: string;
}

export interface BaseMilestone {
  id: string;
  baseAssetId: string;
  recordId: string;
  title: string;
  ownerId: string;
  dueDate: string;
  status: 'Planned' | 'In Progress' | 'Completed';
}

export type BaseAppLayout = 'portal' | 'pipeline' | 'kpi_tracker' | 'intake_hub';

export interface BaseAppWidgets {
  showKpis: boolean;
  showQuickCreate: boolean;
  showStageFilter: boolean;
  showSearch: boolean;
  allowInlineStageUpdate: boolean;
  showAccountColumn: boolean;
}

export interface BaseCustomApp {
  id: string;
  baseAssetId: string;
  name: string;
  description: string;
  layout: BaseAppLayout;
  sourceTables: ('initiatives' | 'accounts' | 'milestones')[];
  published: boolean;
  shareSlug: string;
  promptHistory: string[];
  widgets: BaseAppWidgets;
  updatedAt: string;
}

export interface BaseAutomationRule {
  id: string;
  baseAssetId: string;
  name: string;
  triggerField: 'stage' | 'priority' | 'new_record';
  triggerValue: string;
  actionKind: 'chat_channel' | 'create_task' | 'notify_owner';
  targetChannelId?: string;
  actionDescription: string;
  enabled: boolean;
  executions: number;
  lastTriggered: string;
}

export interface BaseTemplateRecordSeed {
  title: string;
  ownerId?: string;
  department: string;
  stage: BaseStage;
  priority: BaseRecord['priority'];
  budget: number;
  targetDate: string;
  notes: string;
  aiFieldSummary: string;
  aiFilled: boolean;
  score?: number;
}

export interface BaseTemplateDefinition {
  id: BaseTemplateId;
  title: string;
  description: string;
  records: BaseTemplateRecordSeed[];
}

export type AiProviderMode = 'managed_cloud' | 'byok' | 'private_llm';

export interface AiExcludedFolder {
  id: string;
  name: string;
  department: string;
  itemCount: number;
  excluded: boolean;
}

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  actorId: string;
  category: 'AUTH' | 'DLP' | 'PERMISSION' | 'APPROVAL' | 'AI_RAG' | 'WORKSPACE' | 'CALENDAR';
  action: string;
  target: string;
  status: 'ALLOWED' | 'BLOCKED' | 'RECORDED';
  detail: string;
}

export type CopilotScope = 'all' | 'files' | 'tasks' | 'comms';

export interface CopilotCitation {
  label: string;
  module: ModuleId;
  entityId?: string;
}

export interface CopilotActionProposal {
  id: string;
  kind: 'create_task' | 'schedule_meeting' | 'run_ai_fill' | 'approve_request';
  label: string;
  description: string;
  payload: {
    title: string;
    dueDate?: string;
    date?: string;
    dayIndex?: number;
    startHour?: number;
    roomId?: string;
    approvalId?: string;
    projectId?: string;
    location?: string;
    attendeeIds?: string[];
  };
  confirmed?: boolean;
  cancelled?: boolean;
}

export interface CopilotMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  agentId?: string;
  rbacFilterNotice?: string;
  citations?: CopilotCitation[];
  actionProposal?: CopilotActionProposal;
}

export interface CopilotSession {
  id: string;
  title: string;
  updatedAt: string;
  messages: CopilotMessage[];
  projectId?: string;
  ownerId?: string;
  agentId?: string | null;
}

export type AgentVisibility = 'personal' | 'team' | 'organization' | 'project';
export type AgentStatus = 'published' | 'draft' | 'paused';
export type AgentAutonomyMode = 'read-only' | 'hitl-confirm';
export type AgentToolId =
  | 'search_workspace'
  | 'query_base'
  | 'search_tasks'
  | 'search_meetings'
  | 'search_approvals'
  | 'create_task'
  | 'draft_email'
  | 'summarize_thread';
export type AgentAccentTone = 'blue' | 'emerald' | 'amber' | 'teal' | 'slate' | 'rose' | 'sky';
export type AgentIconId =
  | 'book-open'
  | 'clipboard-list'
  | 'bug'
  | 'receipt'
  | 'pen-line'
  | 'compass'
  | 'bot';

export interface AgentDefinition {
  id: string;
  name: string;
  handle: string;
  tagline: string;
  description: string;
  icon: AgentIconId;
  accentTone: AgentAccentTone;
  visibility: AgentVisibility;
  status: AgentStatus;
  ownerId: string;
  ownerTeamId?: string;
  projectId?: string;
  instructions: string;
  starterPrompts: string[];
  knowledgeSpaceIds: string[];
  knowledgeProjectIds: string[];
  knowledgeAssetIds: string[];
  allowedTools: AgentToolId[];
  autonomyMode: AgentAutonomyMode;
  allowExternalGuests: boolean;
  createdAt: string;
  updatedAt: string;
  usageCount: number;
}

export type AgentAuditOutcome = 'allowed' | 'filtered' | 'blocked';
export type AgentAuditSurface = 'agents-playground' | 'home' | 'chat-dm' | 'chat-group';

export interface AgentAuditEntry {
  id: string;
  agentId: string;
  agentName: string;
  agentVisibility?: AgentVisibility;
  agentOwnerId?: string;
  agentOwnerTeamId?: string;
  invokedByUserId: string;
  surface: AgentAuditSurface;
  channelId?: string;
  prompt: string;
  outcome: AgentAuditOutcome;
  reason: string;
  retrievedAssetIds: string[];
  blockedAssetIds: string[];
  timestamp: string;
}

export interface CreateAgentInput {
  name: string;
  handle?: string;
  tagline?: string;
  description?: string;
  icon?: AgentIconId;
  accentTone?: AgentAccentTone;
  visibility: AgentVisibility;
  status?: AgentStatus;
  ownerTeamId?: string;
  projectId?: string;
  instructions: string;
  starterPrompts?: string[];
  knowledgeSpaceIds?: string[];
  knowledgeProjectIds?: string[];
  knowledgeAssetIds?: string[];
  allowedTools?: AgentToolId[];
  autonomyMode?: AgentAutonomyMode;
  allowExternalGuests?: boolean;
}

export type UpdateAgentInput = Partial<CreateAgentInput>;

export interface InboxNotification {
  id: string;
  kind: 'mention' | 'comment' | 'task' | 'meeting';
  title: string;
  preview: string;
  actorId: string;
  recipientId?: string;
  timestamp: string;
  unread: boolean;
  targetModule: ModuleId;
  targetEntityId?: string;
}

export type MailFolder = 'inbox' | 'starred' | 'sent' | 'drafts' | 'archive';

export interface EmailThreadReply {
  id: string;
  fromName: string;
  fromEmail: string;
  timestamp: string;
  body: string;
}

export interface EmailMessage {
  id: string;
  ownerId?: string;
  folder: Exclude<MailFolder, 'starred'>;
  fromName: string;
  fromEmail: string;
  toEmail: string;
  subject: string;
  preview: string;
  body: string;
  timestamp: string;
  unread: boolean;
  starred: boolean;
  labels?: string[];
  threadReplies?: EmailThreadReply[];
  convertedTaskId?: string;
}

export interface ToastNotice {
  id: string;
  title: string;
  description?: string;
  tone?: 'info' | 'success' | 'ai';
}
