import { canViewAsset, canViewChannel } from '../lib/permissions';
import type {
  AgentAuditEntry,
  AgentDefinition,
  AiExcludedFolder,
  ApprovalChainStep,
  ApprovalRequest,
  AuditLogEntry,
  BaseAccount,
  BaseAutomationRule,
  BaseCustomApp,
  BaseCustomTable,
  BaseMilestone,
  BaseRecord,
  BaseTemplateDefinition,
  CalendarEvent,
  ChatChannel,
  ChatMessage,
  CopilotSession,
  DepartmentNode,
  EmailMessage,
  ExternalContact,
  InboxNotification,
  MeetingRecord,
  MeetingRoom,
  TaskItem,
  TaskProject,
  TaskSprint,
  Team,
  UserGroup,
  UserProfile,
  WorkspaceAsset,
  WorkspaceOrganization,
  WorkspaceSpace,
} from '../types/achilles';
import {
  CURRENT_USER_ID,
  INITIAL_SPACES,
  INITIAL_TEAMS,
  SEED_AGENTS,
  SEED_AGENT_AUDIT_LOGS,
  SEED_AI_EXCLUDED_FOLDERS,
  SEED_APPROVALS,
  SEED_ASSETS,
  SEED_AUDIT_LOGS,
  SEED_BASE_ACCOUNTS,
  SEED_BASE_APPS,
  SEED_BASE_AUTOMATIONS,
  SEED_BASE_MILESTONES,
  SEED_BASE_RECORDS,
  SEED_BASE_TEMPLATES,
  SEED_CALENDAR_EVENTS,
  SEED_CHANNELS,
  SEED_COPILOT_SESSIONS,
  SEED_DEPARTMENTS,
  SEED_EMAILS,
  SEED_EXTERNAL_CONTACTS,
  SEED_GROUPS,
  SEED_MEETINGS,
  SEED_MEETING_ROOMS,
  SEED_MESSAGES,
  SEED_NOTIFICATIONS,
  SEED_ORGANIZATION,
  SEED_PROJECTS,
  SEED_SPRINTS,
  SEED_TASKS,
  SEED_USERS,
} from './seedData';

export interface WorkspaceSnapshot {
  organization: WorkspaceOrganization;
  users: UserProfile[];
  teams: Team[];
  spaces: WorkspaceSpace[];
  departments: DepartmentNode[];
  groups: UserGroup[];
  projects: TaskProject[];
  sprints: TaskSprint[];
  assets: WorkspaceAsset[];
  baseRecords: BaseRecord[];
  baseAccounts: BaseAccount[];
  baseMilestones: BaseMilestone[];
  baseCustomTables: BaseCustomTable[];
  baseApps: BaseCustomApp[];
  baseAutomations: BaseAutomationRule[];
  baseTemplates: BaseTemplateDefinition[];
  channels: ChatChannel[];
  messages: ChatMessage[];
  emails: EmailMessage[];
  calendarEvents: CalendarEvent[];
  meetingRooms: MeetingRoom[];
  meetings: MeetingRecord[];
  tasks: TaskItem[];
  approvals: ApprovalRequest[];
  agents: AgentDefinition[];
  agentAuditLogs: AgentAuditEntry[];
  notifications: InboxNotification[];
  auditLogs: AuditLogEntry[];
  aiExcludedFolders: AiExcludedFolder[];
  copilotSessions: CopilotSession[];
  externalContacts: ExternalContact[];
  defaultUserId: string;
}

export interface WorkspaceDataSource {
  id: string;
  mode: 'demo' | 'api';
  loadInitialSnapshot: () => WorkspaceSnapshot;
}

export const seedWorkspaceDataSource: WorkspaceDataSource = {
  id: 'seed-demo',
  mode: 'demo',
  loadInitialSnapshot: (): WorkspaceSnapshot => ({
    organization: {
      ...SEED_ORGANIZATION,
      calendarSettings: {
        ...SEED_ORGANIZATION.calendarSettings,
        workingDays: [...SEED_ORGANIZATION.calendarSettings.workingDays],
        holidays: SEED_ORGANIZATION.calendarSettings.holidays.map((h) => ({ ...h })),
      },
    },
    users: SEED_USERS.map((u) => ({ ...u })),
    teams: INITIAL_TEAMS.map((t) => ({ ...t, memberIds: [...t.memberIds] })),
    spaces: INITIAL_SPACES.map((s) => ({
      ...s,
      managerIds: [...s.managerIds],
      memberIds: s.memberIds ? [...s.memberIds] : undefined,
    })),
    departments: SEED_DEPARTMENTS.map((d) => ({ ...d })),
    groups: SEED_GROUPS.map((g) => ({ ...g, memberIds: [...g.memberIds] })),
    projects: SEED_PROJECTS.map((p) => ({ ...p, memberIds: [...p.memberIds] })),
    sprints: SEED_SPRINTS.map((s) => ({ ...s })),
    assets: SEED_ASSETS.map((a) => ({
      ...a,
      guests: a.guests.map((g) => ({ ...g })),
      projectIds: a.projectIds ? [...a.projectIds] : undefined,
      sheetCells: a.sheetCells ? { ...a.sheetCells } : undefined,
    })),
    baseRecords: SEED_BASE_RECORDS.map((r) => ({ ...r })),
    baseAccounts: SEED_BASE_ACCOUNTS.map((a) => ({ ...a })),
    baseMilestones: SEED_BASE_MILESTONES.map((m) => ({ ...m })),
    baseCustomTables: [],
    baseApps: SEED_BASE_APPS.map((app) => ({
      ...app,
      sourceTables: [...app.sourceTables],
      promptHistory: [...app.promptHistory],
      widgets: { ...app.widgets },
    })),
    baseAutomations: SEED_BASE_AUTOMATIONS.map((rule) => ({ ...rule })),
    baseTemplates: SEED_BASE_TEMPLATES.map((tpl) => ({
      ...tpl,
      records: tpl.records.map((rec) => ({ ...rec })),
    })),
    channels: SEED_CHANNELS.map((c) => ({
      ...c,
      unreadByUser: { ...c.unreadByUser },
      memberIds: [...c.memberIds],
      agentIds: c.agentIds ? [...c.agentIds] : undefined,
    })),
    messages: SEED_MESSAGES.map((m) => ({ ...m })),
    emails: SEED_EMAILS.map((e) => ({
      ...e,
      labels: e.labels ? [...e.labels] : undefined,
      threadReplies: e.threadReplies ? e.threadReplies.map((r) => ({ ...r })) : undefined,
    })),
    calendarEvents: SEED_CALENDAR_EVENTS.map((ev) => ({
      ...ev,
      attendeeIds: [...ev.attendeeIds],
    })),
    meetingRooms: SEED_MEETING_ROOMS.map((r) => ({
      ...r,
      equipment: [...r.equipment],
    })),
    meetings: SEED_MEETINGS.map((m) => ({
      ...m,
      participantIds: [...m.participantIds],
      transcript: m.transcript.map((t) => ({ ...t })),
      keyDecisions: [...m.keyDecisions],
      actionItems: m.actionItems.map((ai) => ({ ...ai })),
    })),
    tasks: SEED_TASKS.map((t) => ({
      ...t,
      labels: t.labels ? [...t.labels] : undefined,
      subtasks: t.subtasks ? t.subtasks.map((s) => ({ ...s })) : undefined,
      comments: t.comments ? t.comments.map((c) => ({ ...c })) : undefined,
      activityLog: t.activityLog ? t.activityLog.map((a) => ({ ...a })) : undefined,
    })),
    approvals: SEED_APPROVALS.map((apr) => ({
      ...apr,
      chain: apr.chain.map((step) => ({ ...step })),
    })),
    agents: SEED_AGENTS.map((ag) => ({
      ...ag,
      starterPrompts: [...ag.starterPrompts],
      knowledgeSpaceIds: [...ag.knowledgeSpaceIds],
      knowledgeProjectIds: [...ag.knowledgeProjectIds],
      knowledgeAssetIds: [...ag.knowledgeAssetIds],
      allowedTools: [...ag.allowedTools],
    })),
    agentAuditLogs: SEED_AGENT_AUDIT_LOGS.map((log) => ({
      ...log,
      retrievedAssetIds: [...log.retrievedAssetIds],
      blockedAssetIds: [...log.blockedAssetIds],
    })),
    notifications: SEED_NOTIFICATIONS.map((n) => ({ ...n })),
    auditLogs: SEED_AUDIT_LOGS.map((l) => ({ ...l })),
    aiExcludedFolders: SEED_AI_EXCLUDED_FOLDERS.map((f) => ({ ...f })),
    copilotSessions: SEED_COPILOT_SESSIONS.map((s) => ({
      ...s,
      messages: s.messages.map((m) => ({ ...m })),
    })),
    externalContacts: SEED_EXTERNAL_CONTACTS.map((c) => ({ ...c })),
    defaultUserId: CURRENT_USER_ID,
  }),
};

export interface ResolvedApprovalRoute {
  chain: ApprovalChainStep[];
  firstApprover: UserProfile;
  secondApprover: UserProfile | null;
  chatChannelId: string;
  archiveBaseId?: string;
}

export function resolveApprovalRoute(params: {
  requester: UserProfile;
  category: ApprovalRequest['category'];
  users: UserProfile[];
  teams: Team[];
  channels: ChatChannel[];
  assets: WorkspaceAsset[];
  spaces: WorkspaceSpace[];
}): ResolvedApprovalRoute {
  const { requester, category, users, teams, channels, assets, spaces } = params;

  const needsFinanceReview =
    category === 'Expense' ||
    category === 'Equipment' ||
    category === 'Vendor' ||
    category === 'Purchase Request' ||
    category === 'Expense Claim';

  const internalOthers = users.filter((u) => u.id !== requester.id && u.orgRole !== 'guest');

  const directManager =
    requester.managerId && requester.managerId !== requester.id
      ? users.find((u) => u.id === requester.managerId && u.orgRole !== 'guest')
      : undefined;

  const teamLeadId = teams.find(
    (t) => t.memberIds.includes(requester.id) && t.leadId !== requester.id
  )?.leadId;
  const teamLeadUser = teamLeadId
    ? users.find((u) => u.id === teamLeadId && u.orgRole !== 'guest')
    : undefined;

  const adminUser = internalOthers.find((u) => u.orgRole === 'admin');
  const ownerUser = internalOthers.find((u) => u.orgRole === 'owner');
  const financeLeadUser = internalOthers.find(
    (u) => /finance/i.test(u.departmentName) || /finance/i.test(u.role)
  );
  const opsLeadUser = internalOthers.find(
    (u) => /operations/i.test(u.departmentName) || /operations/i.test(u.role) || u.orgRole === 'admin'
  );

  const firstApprover =
    directManager ?? teamLeadUser ?? opsLeadUser ?? adminUser ?? ownerUser ?? internalOthers[0] ?? requester;

  const secondaryCandidate = needsFinanceReview
    ? financeLeadUser ?? opsLeadUser ?? adminUser ?? ownerUser
    : opsLeadUser ?? ownerUser ?? adminUser ?? financeLeadUser;

  const secondApprover =
    secondaryCandidate &&
    secondaryCandidate.id !== firstApprover.id &&
    secondaryCandidate.id !== requester.id
      ? secondaryCandidate
      : null;

  const isFirstFinance =
    /finance/i.test(firstApprover.departmentName) || /finance/i.test(firstApprover.role);

  const chain: ApprovalChainStep[] = [
    {
      approverId: requester.id,
      roleLabel: `Requester · ${requester.departmentName}`,
      state: 'approved',
    },
    {
      approverId: firstApprover.id,
      roleLabel: isFirstFinance ? firstApprover.role : `${firstApprover.role} Review`,
      state: 'current',
    },
  ];

  if (secondApprover) {
    chain.push({
      approverId: secondApprover.id,
      roleLabel: needsFinanceReview ? 'Finance Sign-off' : 'Operations Sign-off',
      state: 'waiting',
    });
  }

  const viewableGroupChannels = channels.filter(
    (c) => c.kind === 'channel' && canViewChannel(requester, c)
  );
  const financeChannel = viewableGroupChannels.find(
    (c) => /finance/i.test(c.name) || /finance|budget|procurement/i.test(c.description)
  );
  const deptChannel = viewableGroupChannels.find((c) =>
    c.name.toLowerCase().includes(requester.departmentName.toLowerCase())
  );
  const teamChannel = viewableGroupChannels.find((c) => !/general/i.test(c.name));
  const destChannel =
    (needsFinanceReview ? financeChannel : undefined) ??
    deptChannel ??
    teamChannel ??
    viewableGroupChannels[0] ??
    channels.find((c) => canViewChannel(requester, c)) ??
    channels[0];

  const viewableBases = assets.filter(
    (a) => a.type === 'base' && canViewAsset(requester, a, spaces, teams)
  );
  const archiveBase =
    viewableBases.find(
      (a) => a.templateKind === 'roadmap' || /roadmap|ops|approval/i.test(a.title)
    ) ??
    viewableBases[0] ??
    assets.find((a) => a.type === 'base');

  return {
    chain,
    firstApprover,
    secondApprover,
    chatChannelId: destChannel?.id ?? '',
    archiveBaseId: archiveBase?.id,
  };
}
