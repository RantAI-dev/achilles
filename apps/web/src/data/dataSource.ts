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
