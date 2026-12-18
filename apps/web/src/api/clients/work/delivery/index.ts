import type { Transport } from '../../../http';
import type { components } from '../../../schema.gen';
import { createWorkApprovalClient } from './approvals';

export * from './approvals';

type Schema = components['schemas'];

export type WorkRequest = Schema['WorkRequest'];
export type RequestStep = Schema['RequestStep'];
export type NewWorkRequest = Schema['NewWorkRequest'];
export type NewServiceRequest = Schema['NewServiceRequest'];
export type DecideWorkRequest = Schema['DecideWorkRequest'];
export type DecideServiceRequest = Schema['DecideServiceRequest'];
export type ResubmitRequest = Schema['ResubmitRequest'];
export type FulfillRequest = Schema['FulfillRequest'];
export type ResolveRequest = Schema['ResolveRequest'];
export type PageWorkRequest = Schema['Page_WorkRequest'];
export type ProjectControls = Schema['ProjectControls'];
export type ProjectMilestone = Schema['ProjectMilestone'];
export type NewMilestone = Schema['NewMilestone'];
export type PatchMilestone = Schema['PatchMilestone'];
export type ProjectTargetChange = Schema['ProjectTargetChange'];
export type NewTargetChange = Schema['NewTargetChange'];
export type ProjectBudget = Schema['ProjectBudget'];
export type UpsertBudget = Schema['UpsertBudget'];
export type RecordBudgetPayment = Schema['RecordBudgetPayment'];
export type FinanceAccessLevel = 'read' | 'manage';
export type ProjectFinanceAccess = Schema['ProjectFinanceAccess'] & { access: FinanceAccessLevel };
export type ProjectFinanceAccessPage = Omit<Schema['Page_ProjectFinanceAccess'], 'data'> & {
  data: ProjectFinanceAccess[];
};
export type UpsertFinanceAccess = Schema['UpsertFinanceAccess'] & { access: FinanceAccessLevel };
export type ProjectRisk = Schema['ProjectRisk'];
export type NewRisk = Schema['NewRisk'];
export type PatchRisk = Schema['PatchRisk'];
export type ProjectHandover = Schema['ProjectHandover'];
export type NewHandover = Schema['NewHandover'];
export type DecideHandover = Schema['DecideHandover'];
export type ProjectVersionAction = Schema['ProjectVersionAction'];
export type ReopenProject = Schema['ReopenProject'];
export type WorkProject = Schema['WorkProject'];
export type WorkSprint = Schema['WorkSprint'];
export type WorkSprintDetail = Schema['WorkSprintDetail'];
export type SprintSnapshot = Schema['SprintSnapshot'];
export type NewSprint = Schema['NewSprint'];
export type ReplaceSprintItems = Schema['ReplaceSprintItems'];
export type StartSprint = Schema['StartSprint'];
export type FinishSprint = Schema['FinishSprint'];
export type PageWorkSprint = Schema['Page_WorkSprint'];
export type PageProjectMilestone = Schema['Page_ProjectMilestone'];
export type PageProjectTargetChange = Schema['Page_ProjectTargetChange'];
export type PageProjectRisk = Schema['Page_ProjectRisk'];
export type PageProjectHandover = Schema['Page_ProjectHandover'];

export interface RequestOptions {
  signal?: AbortSignal;
}

export interface KeyedRequestOptions extends RequestOptions {
  idempotencyKey: string;
}

export interface PageQuery {
  limit?: number;
  cursor?: string | null;
}

export type RequestListQueue = 'inbox' | 'team' | 'approvals' | 'submitted';

export interface RequestListQuery extends PageQuery {
  queue?: RequestListQueue;
  serviceId?: string;
  projectId?: string;
  teamId?: string;
}

type SignalArg = RequestOptions | AbortSignal | undefined;
type KeyArg = KeyedRequestOptions | string;

function toSignal(value: SignalArg | KeyArg): AbortSignal | undefined {
  if (!value || typeof value === 'string') return undefined;
  if (typeof value === 'object' && 'signal' in value) return value.signal;
  if (typeof AbortSignal !== 'undefined' && value instanceof AbortSignal) return value;
  if (typeof value === 'object' && 'aborted' in value) return value as AbortSignal;
  return undefined;
}

function toKey(value: KeyArg): string {
  return typeof value === 'string' ? value : value.idempotencyKey;
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

function pageQuery(query?: PageQuery): string {
  if (!query) return '';
  const params = new URLSearchParams();
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.cursor !== undefined && query.cursor !== null) {
    params.set('cursor', query.cursor);
  }
  const raw = params.toString();
  return raw ? `?${raw}` : '';
}

function requestQuery(query?: RequestListQuery): string {
  if (!query) return '';
  const params = new URLSearchParams();
  if (query.queue !== undefined) params.set('queue', query.queue);
  if (query.serviceId !== undefined) params.set('serviceId', query.serviceId);
  if (query.projectId !== undefined) params.set('projectId', query.projectId);
  if (query.teamId !== undefined) params.set('teamId', query.teamId);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.cursor !== undefined && query.cursor !== null) {
    params.set('cursor', query.cursor);
  }
  const raw = params.toString();
  return raw ? `?${raw}` : '';
}

export function createWorkDeliveryClient(t: Transport) {
  return {
    listWorkRequests(
      query?: RequestListQuery,
      options?: SignalArg
    ): Promise<PageWorkRequest> {
      return t.request<PageWorkRequest>({
        method: 'GET',
        path: `/v1/work-requests${requestQuery(query)}`,
        signal: toSignal(options),
      });
    },

    createWorkRequest(
      body: NewWorkRequest,
      options: KeyArg
    ): Promise<WorkRequest> {
      return t.request<WorkRequest>({
        method: 'POST',
        path: '/v1/work-requests',
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    getWorkRequest(
      requestId: string,
      options?: SignalArg
    ): Promise<WorkRequest> {
      return t.request<WorkRequest>({
        method: 'GET',
        path: `/v1/work-requests/${enc(requestId)}`,
        signal: toSignal(options),
      });
    },

    decideWorkRequest(
      requestId: string,
      body: DecideWorkRequest,
      options: KeyArg
    ): Promise<WorkRequest> {
      return t.request<WorkRequest>({
        method: 'POST',
        path: `/v1/work-requests/${enc(requestId)}/decide`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    listRequests(
      query?: RequestListQuery,
      options?: SignalArg
    ): Promise<PageWorkRequest> {
      return t.request<PageWorkRequest>({
        method: 'GET',
        path: `/v1/requests${requestQuery(query)}`,
        signal: toSignal(options),
      });
    },

    createRequest(
      body: NewServiceRequest,
      options: KeyArg
    ): Promise<WorkRequest> {
      return t.request<WorkRequest>({
        method: 'POST',
        path: '/v1/requests',
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    getRequest(
      requestId: string,
      options?: SignalArg
    ): Promise<WorkRequest> {
      return t.request<WorkRequest>({
        method: 'GET',
        path: `/v1/requests/${enc(requestId)}`,
        signal: toSignal(options),
      });
    },

    decideRequest(
      requestId: string,
      body: DecideServiceRequest,
      options: KeyArg
    ): Promise<WorkRequest> {
      return t.request<WorkRequest>({
        method: 'POST',
        path: `/v1/requests/${enc(requestId)}/decisions`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    resubmitRequest(
      requestId: string,
      body: ResubmitRequest,
      options: KeyArg
    ): Promise<WorkRequest> {
      return t.request<WorkRequest>({
        method: 'POST',
        path: `/v1/requests/${enc(requestId)}/resubmit`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    fulfillRequest(
      requestId: string,
      body: FulfillRequest,
      options: KeyArg
    ): Promise<WorkRequest> {
      return t.request<WorkRequest>({
        method: 'POST',
        path: `/v1/requests/${enc(requestId)}/fulfill`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    resolveRequest(
      requestId: string,
      body: ResolveRequest,
      options: KeyArg
    ): Promise<WorkRequest> {
      return t.request<WorkRequest>({
        method: 'POST',
        path: `/v1/requests/${enc(requestId)}/resolve`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    getControls(
      projectId: string,
      options?: SignalArg
    ): Promise<ProjectControls> {
      return t.request<ProjectControls>({
        method: 'GET',
        path: `/v1/projects/${enc(projectId)}/controls`,
        signal: toSignal(options),
      });
    },

    listMilestones(
      projectId: string,
      query?: PageQuery,
      options?: SignalArg
    ): Promise<PageProjectMilestone> {
      return t.request<PageProjectMilestone>({
        method: 'GET',
        path: `/v1/projects/${enc(projectId)}/milestones${pageQuery(query)}`,
        signal: toSignal(options),
      });
    },

    createMilestone(
      projectId: string,
      body: NewMilestone,
      options: KeyArg
    ): Promise<ProjectMilestone> {
      return t.request<ProjectMilestone>({
        method: 'POST',
        path: `/v1/projects/${enc(projectId)}/milestones`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    updateMilestone(
      projectId: string,
      milestoneId: string,
      body: PatchMilestone,
      options?: SignalArg
    ): Promise<ProjectMilestone> {
      return t.request<ProjectMilestone>({
        method: 'PATCH',
        path: `/v1/projects/${enc(projectId)}/milestones/${enc(milestoneId)}`,
        body,
        signal: toSignal(options),
      });
    },

    listTargetChanges(
      projectId: string,
      query?: PageQuery,
      options?: SignalArg
    ): Promise<PageProjectTargetChange> {
      return t.request<PageProjectTargetChange>({
        method: 'GET',
        path: `/v1/projects/${enc(projectId)}/target-changes${pageQuery(query)}`,
        signal: toSignal(options),
      });
    },

    recordTargetChange(
      projectId: string,
      body: NewTargetChange,
      options: KeyArg
    ): Promise<ProjectTargetChange> {
      return t.request<ProjectTargetChange>({
        method: 'POST',
        path: `/v1/projects/${enc(projectId)}/target-changes`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    getBudget(
      projectId: string,
      options?: SignalArg
    ): Promise<ProjectBudget> {
      return t.request<ProjectBudget>({
        method: 'GET',
        path: `/v1/projects/${enc(projectId)}/budget`,
        signal: toSignal(options),
      });
    },

    upsertBudget(
      projectId: string,
      body: UpsertBudget,
      options?: SignalArg
    ): Promise<ProjectBudget> {
      return t.request<ProjectBudget>({
        method: 'PUT',
        path: `/v1/projects/${enc(projectId)}/budget`,
        body,
        signal: toSignal(options),
      });
    },

    recordBudgetPayment(
      projectId: string,
      body: RecordBudgetPayment,
      options: KeyArg
    ): Promise<ProjectBudget> {
      return t.request<ProjectBudget>({
        method: 'POST',
        path: `/v1/projects/${enc(projectId)}/budget/payments`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    listFinanceAccess(
      projectId: string,
      query?: PageQuery,
      options?: SignalArg
    ): Promise<ProjectFinanceAccessPage> {
      return t.request<ProjectFinanceAccessPage>({
        method: 'GET',
        path: `/v1/projects/${enc(projectId)}/finance-access${pageQuery(query)}`,
        signal: toSignal(options),
      });
    },

    upsertFinanceAccess(
      projectId: string,
      userId: string,
      body: UpsertFinanceAccess,
      options?: SignalArg
    ): Promise<ProjectFinanceAccess> {
      return t.request<ProjectFinanceAccess>({
        method: 'PUT',
        path: `/v1/projects/${enc(projectId)}/finance-access/${enc(userId)}`,
        body,
        signal: toSignal(options),
      });
    },

    revokeFinanceAccess(
      projectId: string,
      userId: string,
      options?: SignalArg
    ): Promise<void> {
      return t.request<void>({
        method: 'DELETE',
        path: `/v1/projects/${enc(projectId)}/finance-access/${enc(userId)}`,
        signal: toSignal(options),
      });
    },

    listRisks(
      projectId: string,
      query?: PageQuery,
      options?: SignalArg
    ): Promise<PageProjectRisk> {
      return t.request<PageProjectRisk>({
        method: 'GET',
        path: `/v1/projects/${enc(projectId)}/risks${pageQuery(query)}`,
        signal: toSignal(options),
      });
    },

    createRisk(
      projectId: string,
      body: NewRisk,
      options: KeyArg
    ): Promise<ProjectRisk> {
      return t.request<ProjectRisk>({
        method: 'POST',
        path: `/v1/projects/${enc(projectId)}/risks`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    updateRisk(
      projectId: string,
      riskId: string,
      body: PatchRisk,
      options?: SignalArg
    ): Promise<ProjectRisk> {
      return t.request<ProjectRisk>({
        method: 'PATCH',
        path: `/v1/projects/${enc(projectId)}/risks/${enc(riskId)}`,
        body,
        signal: toSignal(options),
      });
    },

    listHandovers(
      projectId: string,
      query?: PageQuery,
      options?: SignalArg
    ): Promise<PageProjectHandover> {
      return t.request<PageProjectHandover>({
        method: 'GET',
        path: `/v1/projects/${enc(projectId)}/handovers${pageQuery(query)}`,
        signal: toSignal(options),
      });
    },

    submitHandover(
      projectId: string,
      body: NewHandover,
      options: KeyArg
    ): Promise<ProjectHandover> {
      return t.request<ProjectHandover>({
        method: 'POST',
        path: `/v1/projects/${enc(projectId)}/handovers`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    decideHandover(
      handoverId: string,
      body: DecideHandover,
      options: KeyArg
    ): Promise<ProjectHandover> {
      return t.request<ProjectHandover>({
        method: 'POST',
        path: `/v1/handovers/${enc(handoverId)}/decide`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    archiveProject(
      projectId: string,
      body: ProjectVersionAction,
      options: KeyArg
    ): Promise<WorkProject> {
      return t.request<WorkProject>({
        method: 'POST',
        path: `/v1/projects/${enc(projectId)}/archive`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    restoreProject(
      projectId: string,
      body: ProjectVersionAction,
      options: KeyArg
    ): Promise<WorkProject> {
      return t.request<WorkProject>({
        method: 'POST',
        path: `/v1/projects/${enc(projectId)}/restore`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    reopenProject(
      projectId: string,
      body: ReopenProject,
      options: KeyArg
    ): Promise<WorkProject> {
      return t.request<WorkProject>({
        method: 'POST',
        path: `/v1/projects/${enc(projectId)}/reopen`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    listSprints(
      projectId: string,
      query?: PageQuery,
      options?: SignalArg
    ): Promise<PageWorkSprint> {
      return t.request<PageWorkSprint>({
        method: 'GET',
        path: `/v1/projects/${enc(projectId)}/sprints${pageQuery(query)}`,
        signal: toSignal(options),
      });
    },

    createSprint(
      projectId: string,
      body: NewSprint,
      options: KeyArg
    ): Promise<WorkSprint> {
      return t.request<WorkSprint>({
        method: 'POST',
        path: `/v1/projects/${enc(projectId)}/sprints`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    getSprint(
      sprintId: string,
      options?: SignalArg
    ): Promise<WorkSprintDetail> {
      return t.request<WorkSprintDetail>({
        method: 'GET',
        path: `/v1/sprints/${enc(sprintId)}`,
        signal: toSignal(options),
      });
    },

    replaceSprintItems(
      sprintId: string,
      body: ReplaceSprintItems,
      options?: SignalArg
    ): Promise<WorkSprintDetail> {
      return t.request<WorkSprintDetail>({
        method: 'PUT',
        path: `/v1/sprints/${enc(sprintId)}/items`,
        body,
        signal: toSignal(options),
      });
    },

    startSprint(
      sprintId: string,
      body: StartSprint,
      options: KeyArg
    ): Promise<WorkSprintDetail> {
      return t.request<WorkSprintDetail>({
        method: 'POST',
        path: `/v1/sprints/${enc(sprintId)}/start`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },

    finishSprint(
      sprintId: string,
      body: FinishSprint,
      options: KeyArg
    ): Promise<WorkSprintDetail> {
      return t.request<WorkSprintDetail>({
        method: 'POST',
        path: `/v1/sprints/${enc(sprintId)}/finish`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },
    ...createWorkApprovalClient(t),
  };
}

export type WorkDeliveryClient = ReturnType<typeof createWorkDeliveryClient>;
