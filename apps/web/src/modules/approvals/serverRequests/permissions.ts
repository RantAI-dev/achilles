import type { RequestStep, WorkRequest } from '../../../api/clients/work/delivery';
import type { WorkProject, WorkTeamSummary } from '../../../api/clients/work/contexts';

export interface ActorInfo {
  id: string;
  name: string;
  orgRole: string;
  isGuest: boolean;
}

export interface RequestContextData {
  projects: readonly WorkProject[];
  teams: readonly WorkTeamSummary[];
}

export function isOrgAdmin(actor: ActorInfo): boolean {
  return actor.orgRole === 'owner' || actor.orgRole === 'admin';
}

export function isTeamLead(actor: ActorInfo, teamId: string, data: RequestContextData): boolean {
  return data.teams.some((team) => team.id === teamId && team.leadId === actor.id);
}

export function leadsAnyTeam(actor: ActorInfo, data: RequestContextData): boolean {
  return data.teams.some((team) => team.leadId === actor.id);
}

export function isProjectManager(actor: ActorInfo, projectId: string, data: RequestContextData): boolean {
  if (isOrgAdmin(actor)) return true;
  const project = data.projects.find((candidate) => candidate.id === projectId);
  if (!project) return false;
  if (project.leadId === actor.id) return true;
  if (project.visibility !== 'private' && project.ownerTeamId) {
    return isTeamLead(actor, project.ownerTeamId, data);
  }
  return false;
}

export function canTriageRequest(
  actor: ActorInfo,
  request: WorkRequest,
  data: RequestContextData,
): boolean {
  if (actor.isGuest || request.serviceId !== 'work_request' || request.decisionStatus !== 'pending') return false;
  if (request.projectId) return isProjectManager(actor, request.projectId, data);
  if (request.destinationTeamId) {
    return isOrgAdmin(actor) || isTeamLead(actor, request.destinationTeamId, data);
  }
  return isOrgAdmin(actor) || leadsAnyTeam(actor, data);
}

/** Whether the actor would hold this step's authority, before the ban on deciding one's own request. */
export function matchesStepAuthority(
  actor: ActorInfo,
  request: WorkRequest,
  step: RequestStep,
  data: RequestContextData,
): boolean {
  if (step.approverId) return step.approverId === actor.id;
  if (step.teamId) return isOrgAdmin(actor) || isTeamLead(actor, step.teamId, data);
  if (request.projectId) return isProjectManager(actor, request.projectId, data);
  if (request.destinationTeamId) {
    return isOrgAdmin(actor) || isTeamLead(actor, request.destinationTeamId, data);
  }
  return isOrgAdmin(actor) || leadsAnyTeam(actor, data);
}

export function canDecideStep(
  actor: ActorInfo,
  request: WorkRequest,
  step: RequestStep,
  data: RequestContextData,
): boolean {
  if (actor.isGuest) return false;
  if (request.reporterId === actor.id) return false;
  if (step.revision !== request.revision || step.status !== 'pending') return false;
  return matchesStepAuthority(actor, request, step, data);
}

export function actionableSteps(
  actor: ActorInfo,
  request: WorkRequest,
  data: RequestContextData,
): RequestStep[] {
  if (request.decisionStatus !== 'pending') return [];
  return request.steps.filter(
    (step) => step.revision === request.revision && step.status === 'pending' && canDecideStep(actor, request, step, data),
  );
}

export function currentPendingSteps(request: WorkRequest): RequestStep[] {
  return request.steps.filter((step) => step.revision === request.revision && step.status === 'pending');
}

export function canFulfillRequest(
  actor: ActorInfo,
  request: WorkRequest,
  data: RequestContextData,
): boolean {
  if (actor.isGuest) return false;
  const isApprover = request.steps.some((step) => step.approverId === actor.id);
  if (request.projectId) {
    return isProjectManager(actor, request.projectId, data) || isApprover;
  }
  if (isOrgAdmin(actor) || isApprover) return true;
  if (request.destinationTeamId) return isTeamLead(actor, request.destinationTeamId, data);
  return leadsAnyTeam(actor, data);
}

export function canResubmitRequest(actor: ActorInfo, request: WorkRequest): boolean {
  return !actor.isGuest && request.reporterId === actor.id && request.decisionStatus === 'changes_requested';
}

export function isReporter(actor: ActorInfo, request: WorkRequest): boolean {
  return request.reporterId === actor.id;
}
