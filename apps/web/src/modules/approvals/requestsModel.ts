import {
  canDecideApproval,
  canTriageProject,
  canViewApproval,
  canViewProject,
  isAnyTeamLead,
  isOrgAdmin,
  isTeamLead,
} from '../../lib/permissions';
import type {
  ApprovalRequest,
  TaskItem,
  TaskProject,
  Team,
  UserProfile,
} from '../../types/achilles';
import {
  SERVICE_META,
  type RequestDecision,
  type RequestFulfillmentView,
  type RequestKind,
  type RequestQueueSection,
  type RequestRecord,
  type RequestService,
  type RequestView,
} from './requestsTypes';

export function serviceFromApproval(approval: ApprovalRequest): RequestService {
  switch (approval.category) {
    case 'Leave Request':
    case 'Leave':
      return 'leave';
    case 'System Access':
      return 'access';
    case 'Purchase Request':
    case 'Equipment':
    case 'Expense Claim':
    case 'Expense':
    case 'Travel':
    case 'Vendor':
    default:
      return 'purchase';
  }
}

export function approvalCategoryForService(
  service: RequestService
): ApprovalRequest['category'] | null {
  if (service === 'purchase') return 'Purchase Request';
  if (service === 'leave') return 'Leave Request';
  if (service === 'access') return 'System Access';
  return null;
}

export function fulfillmentRequiredFor(
  service: RequestService,
  approval: ApprovalRequest
): boolean {
  if (service === 'access') return approval.category === 'System Access';
  if (service === 'purchase') {
    return approval.category === 'Purchase Request' || approval.category === 'Equipment';
  }
  return false;
}

export function isTaskDone(task: TaskItem): boolean {
  return task.completed || task.status === 'done';
}

export function findTaskForRequest(tasks: TaskItem[], requestId: string): TaskItem | undefined {
  return tasks.find(
    (task) =>
      task.sourceModule === 'approvals' &&
      task.sourceEntityId === requestId &&
      task.sourceLabel === 'Requests'
  );
}

export function canViewTaskForUser(
  user: UserProfile,
  task: TaskItem,
  projects: TaskProject[],
  teams: Team[]
): boolean {
  if (task.projectId) {
    const project = projects.find((p) => p.id === task.projectId);
    return Boolean(
      project &&
        project.status !== 'archived' &&
        canViewProject(user, project, teams)
    );
  }
  if (task.assigneeId === user.id || task.reporterId === user.id) return true;
  if (task.status === 'triage') {
    return user.orgRole !== 'guest' && canTriageProject(user, undefined, teams);
  }
  return isOrgAdmin(user);
}

export function canMutateTaskForUser(
  user: UserProfile,
  task: TaskItem,
  projects: TaskProject[],
  teams: Team[]
): boolean {
  if (task.projectId) {
    const project = projects.find((p) => p.id === task.projectId);
    if (
      !project ||
      project.status === 'archived' ||
      !canViewProject(user, project, teams)
    ) {
      return false;
    }
    if (user.orgRole === 'guest') return task.assigneeId === user.id;
    return true;
  }
  if (task.status === 'triage') return user.orgRole !== 'guest';
  return (
    task.assigneeId === user.id ||
    task.reporterId === user.id ||
    isOrgAdmin(user)
  );
}

interface TriageSubject {
  projectId: string | null;
  teamId: string | null;
}

export function canTriageRequest(
  user: UserProfile,
  request: TriageSubject,
  teams: Team[],
  projects: TaskProject[]
): boolean {
  if (user.orgRole === 'guest') return false;
  if (isOrgAdmin(user)) return true;
  const project = request.projectId
    ? projects.find((p) => p.id === request.projectId)
    : undefined;
  if (request.projectId) {
    if (
      !project ||
      project.status === 'archived' ||
      !canViewProject(user, project, teams)
    ) {
      return false;
    }
  }
  if (project && project.leadId === user.id) return true;
  if (project?.ownerTeamId) {
    const ownerTeam = teams.find((t) => t.id === project.ownerTeamId);
    if (ownerTeam && isTeamLead(user.id, ownerTeam)) return true;
  }
  const team = request.teamId ? teams.find((t) => t.id === request.teamId) : undefined;
  if (team) return isTeamLead(user.id, team);
  return project ? false : isAnyTeamLead(user.id, teams);
}

export function canTriageTeam(user: UserProfile, teamId: string, teams: Team[]): boolean {
  if (user.orgRole === 'guest') return false;
  if (isOrgAdmin(user)) return true;
  const team = teams.find((t) => t.id === teamId);
  return Boolean(team && isTeamLead(user.id, team));
}

export function canViewRequestRecord(
  user: UserProfile,
  record: TriageSubject & { reporterId: string },
  teams: Team[],
  projects: TaskProject[]
): boolean {
  if (record.reporterId === user.id) return true;
  if (isOrgAdmin(user)) return true;
  return canTriageRequest(user, record, teams, projects);
}

export function fulfillmentTarget(
  users: UserProfile[],
  teams: Team[]
): { team?: Team; assignee?: UserProfile } {
  const team =
    teams.find((t) => /finance\s*&\s*ops|operations/i.test(t.name)) ??
    teams.find((t) => /finance|operations/i.test(`${t.name} ${t.description}`));
  const active = users.filter((u) => u.orgRole !== 'guest');
  const operationsPerson = active.find((u) =>
    /operations/i.test(`${u.departmentName} ${u.role}`)
  );
  const teamLead = team ? active.find((u) => u.id === team.leadId) : undefined;
  const teamMember = team
    ? active.find((u) => team.memberIds.includes(u.id))
    : undefined;
  const assignee = operationsPerson ?? teamLead ?? teamMember ?? active[0];
  return { team, assignee };
}

function effectiveDecision(approval: ApprovalRequest, record?: RequestRecord): RequestDecision {
  if (approval.status === 'rejected') return 'rejected';
  if (approval.status === 'approved') return 'approved';
  if (record?.reviewRequest?.kind === 'changes') return 'changes_requested';
  if (record?.reviewRequest?.kind === 'info') return 'needs_info';
  return 'pending';
}

function focusFor(
  projectId: string | null,
  productKey: string | null | undefined,
  focusProjectIds: ReadonlySet<string>,
  focusProductKey: string | null
): boolean {
  return Boolean(
    (projectId && focusProjectIds.has(projectId)) ||
      (productKey && focusProductKey === productKey)
  );
}

function buildApprovalView(args: {
  approval: ApprovalRequest;
  record?: RequestRecord;
  tasks: TaskItem[];
  teams: Team[];
  projects: TaskProject[];
  currentUser: UserProfile;
  focusProjectIds: ReadonlySet<string>;
  focusProductKey: string | null;
}): RequestView {
  const { approval, record, tasks, teams, projects, currentUser } = args;
  const service = record?.service ?? serviceFromApproval(approval);
  const title = record?.title?.trim() ? record.title : approval.title;
  const summary = record?.summary ?? approval.summary;
  const decision = effectiveDecision(approval, record);
  const projectId = record?.projectId ?? null;
  const teamId = record?.teamId ?? null;
  const required = fulfillmentRequiredFor(service, approval);
  const task =
    findTaskForRequest(tasks, approval.id) ??
    (record?.fulfillment?.taskId
      ? tasks.find((t) => t.id === record.fulfillment?.taskId)
      : undefined) ??
    (record?.resultItemId ? tasks.find((t) => t.id === record.resultItemId) : undefined);
  const taskAccessible = Boolean(
    task && canViewTaskForUser(currentUser, task, projects, teams)
  );
  const resultProgress = task ? (isTaskDone(task) ? 'resolved' : 'in_progress') : 'none';

  let status: RequestFulfillmentView['status'] = 'none';
  if (required) {
    if (approval.status === 'approved') {
      status = task
        ? isTaskDone(task)
          ? 'resolved'
          : 'in_progress'
        : 'pending';
    } else {
      status = 'none';
    }
  }
  const fulfillment: RequestFulfillmentView = {
    required,
    status,
    taskId: task?.id,
    taskKey: taskAccessible ? task?.key : undefined,
    taskTitle: taskAccessible ? task?.title : undefined,
    taskStatus: task?.status,
    destinationLabel: service === 'purchase' ? 'Operations' : service === 'access' ? 'IT' : SERVICE_META[service].destination,
    error: record?.fulfillment?.error,
  };

  const currentApproverId = approval.chain.find((s) => s.state === 'current')?.approverId;
  const isReporter = approval.requesterId === currentUser.id;
  const canDecide =
    approval.status === 'pending' &&
    decision === 'pending' &&
    canDecideApproval(currentUser, approval) &&
    !isReporter;
  const canRevise =
    approval.status === 'pending' &&
    isReporter &&
    (decision === 'changes_requested' || decision === 'needs_info');
  const canRetryFulfillment =
    approval.status === 'approved' &&
    required &&
    !task &&
    canViewApproval(currentUser, approval) &&
    currentUser.orgRole !== 'guest';

  const reason =
    record?.reason ??
    (decision === 'rejected' || decision === 'approved'
      ? approval.decisionNote
      : decision === 'changes_requested' || decision === 'needs_info'
        ? record?.reviewRequest?.reason
        : undefined);

  return {
    id: approval.id,
    code: approval.code,
    service,
    kind: 'approval',
    title,
    summary,
    amount: record?.amount ?? approval.amount,
    reporterId: approval.requesterId,
    submittedAt: approval.submittedAt,
    projectId,
    teamId,
    productKey: record?.productKey ?? null,
    productLabel: record?.productLabel,
    source: record?.source,
    approvalId: approval.id,
    approval,
    version: record?.version ?? 1,
    decision,
    reason,
    assigneeId: record?.assigneeId,
    priority: record?.priority,
    resultItemId: task?.id ?? record?.resultItemId ?? record?.fulfillment?.taskId,
    duplicateOfId: record?.duplicateOfId,
    fulfillment,
    resultProgress,
    resultTask: taskAccessible && task ? task : null,
    resultTaskAccessible: taskAccessible,
    duplicateTask: null,
    duplicateTaskAccessible: false,
    history: record?.history ?? [],
    currentApproverId,
    inFocus: focusFor(
      projectId,
      record?.productKey ?? null,
      args.focusProjectIds,
      args.focusProductKey
    ),
    canTriage: false,
    canDecide,
    isReporter,
    canRevise,
    canRetryFulfillment,
    canConfirmFulfillment: Boolean(
      task && !isTaskDone(task) && canMutateTaskForUser(currentUser, task, projects, teams)
    ),
  };
}

function buildRecordView(args: {
  record: RequestRecord;
  tasks: TaskItem[];
  teams: Team[];
  projects: TaskProject[];
  currentUser: UserProfile;
  focusProjectIds: ReadonlySet<string>;
  focusProductKey: string | null;
}): RequestView | null {
  const { record, tasks, teams, projects, currentUser } = args;
  if (record.approvalId) return null;
  if (!canViewRequestRecord(currentUser, record, teams, projects)) return null;
  const kind: RequestKind = record.service === 'feedback' ? 'feedback' : 'triage';
  const decision: RequestDecision =
    record.decision === 'pending' && record.reviewRequest?.kind === 'info'
      ? 'needs_info'
      : record.decision;
  const resultTask = record.resultItemId
    ? tasks.find((t) => t.id === record.resultItemId)
    : undefined;
  const resultAccessible = Boolean(
    resultTask && canViewTaskForUser(currentUser, resultTask, projects, teams)
  );
  const duplicateTask = record.duplicateOfId
    ? tasks.find((t) => t.id === record.duplicateOfId)
    : undefined;
  const duplicateAccessible = Boolean(
    duplicateTask && canViewTaskForUser(currentUser, duplicateTask, projects, teams)
  );
  const isReporter = record.reporterId === currentUser.id;
  const pending = record.decision === 'pending';
  const canTriage =
    pending &&
    record.service === 'work' &&
    canTriageRequest(currentUser, record, teams, projects);
  const reason =
    record.reason ??
    (decision === 'needs_info' || decision === 'changes_requested'
      ? record.reviewRequest?.reason
      : undefined);

  return {
    id: record.id,
    code: record.code,
    service: record.service,
    kind,
    title: record.title,
    summary: record.summary,
    amount: record.amount,
    reporterId: record.reporterId,
    submittedAt: record.submittedAt,
    projectId: record.projectId,
    teamId: record.teamId,
    productKey: record.productKey ?? null,
    productLabel: record.productLabel,
    source: record.source,
    approvalId: undefined,
    approval: null,
    version: record.version,
    decision,
    reason,
    assigneeId: record.assigneeId,
    priority: record.priority,
    resultItemId: record.resultItemId,
    duplicateOfId: record.duplicateOfId,
    fulfillment: {
      required: false,
      status: 'none',
      destinationLabel: SERVICE_META[record.service].destination,
    },
    resultProgress: resultTask
      ? isTaskDone(resultTask)
        ? 'resolved'
        : 'in_progress'
      : 'none',
    resultTask: resultAccessible && resultTask ? resultTask : null,
    resultTaskAccessible: resultAccessible,
    duplicateTask: duplicateAccessible && duplicateTask ? duplicateTask : null,
    duplicateTaskAccessible: duplicateAccessible,
    history: record.history,
    currentApproverId: undefined,
    inFocus: focusFor(
      record.projectId,
      record.productKey ?? null,
      args.focusProjectIds,
      args.focusProductKey
    ),
    canTriage,
    canDecide: false,
    isReporter,
    canRevise:
      isReporter &&
      pending &&
      (decision === 'needs_info' || decision === 'changes_requested'),
    canRetryFulfillment: false,
    canConfirmFulfillment: false,
  };
}

export function buildRequestViews(args: {
  approvals: ApprovalRequest[];
  records: RequestRecord[];
  tasks: TaskItem[];
  teams: Team[];
  projects: TaskProject[];
  currentUser: UserProfile;
  focusProjectIds: ReadonlySet<string>;
  focusProductKey: string | null;
}): RequestView[] {
  const byApproval = new Map<string, RequestRecord>();
  for (const record of args.records) {
    if (record.approvalId) byApproval.set(record.approvalId, record);
  }
  const views: RequestView[] = [];
  for (const approval of args.approvals) {
    if (!canViewApproval(args.currentUser, approval)) continue;
    const record = byApproval.get(approval.id);
    views.push(
      buildApprovalView({
        approval,
        record,
        tasks: args.tasks,
        teams: args.teams,
        projects: args.projects,
        currentUser: args.currentUser,
        focusProjectIds: args.focusProjectIds,
        focusProductKey: args.focusProductKey,
      })
    );
  }
  for (const record of args.records) {
    if (record.approvalId) continue;
    const view = buildRecordView({
      record,
      tasks: args.tasks,
      teams: args.teams,
      projects: args.projects,
      currentUser: args.currentUser,
      focusProjectIds: args.focusProjectIds,
      focusProductKey: args.focusProductKey,
    });
    if (view) views.push(view);
  }
  return views;
}

export function inboxSections(views: RequestView[]): RequestQueueSection[] {
  const needsReview = views.filter(
    (v) =>
      v.kind === 'triage' &&
      (v.decision === 'pending' || v.decision === 'needs_info') &&
      v.canTriage
  );
  const approvals = views.filter(
    (v) =>
      v.kind === 'approval' &&
      v.approval?.status === 'pending' &&
      v.decision === 'pending' &&
      v.canDecide
  );
  const sections: RequestQueueSection[] = [];
  if (needsReview.length > 0) {
    sections.push({ id: 'needs-review', title: 'Needs review', items: needsReview });
  }
  if (approvals.length > 0) {
    sections.push({ id: 'approvals', title: 'Approvals', items: approvals });
  }
  return sections;
}

export function approvalFilterMatches(
  view: RequestView,
  filter: 'pending' | 'approved' | 'rejected' | 'all',
  currentUser: UserProfile
): boolean {
  if (view.kind !== 'approval' || !view.approval) return false;
  const approval = view.approval;
  if (filter === 'all') return true;
  if (filter === 'pending') {
    return (
      approval.status === 'pending' &&
      view.decision === 'pending' &&
      canDecideApproval(currentUser, approval)
    );
  }
  if (filter === 'approved') return approval.status === 'approved';
  return approval.status === 'rejected';
}

export function teamQueueRequests(
  views: RequestView[],
  teamId: string | 'all'
): RequestView[] {
  return views.filter(
    (v) =>
      v.kind === 'triage' &&
      (v.decision === 'pending' || v.decision === 'needs_info') &&
      v.canTriage &&
      (teamId === 'all' || v.teamId === teamId)
  );
}

export function accessibleTasksForAssignment(
  currentUser: UserProfile,
  tasks: TaskItem[],
  projects: TaskProject[],
  teams: Team[]
): TaskItem[] {
  return tasks.filter(
    (task) =>
      task.issueType !== 'epic' &&
      task.status !== 'declined' &&
      canViewTaskForUser(currentUser, task, projects, teams)
  );
}
