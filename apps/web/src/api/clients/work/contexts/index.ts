import type { Transport } from '../../../http';
import type { components } from '../../../schema.gen';
import { randomUuid } from '../../../../lib/randomUuid';

type S = components['schemas'];

export type WorkProject = S['WorkProject'];
export type WorkProduct = S['WorkProduct'];
export type NewProject = S['NewProject'];
export type NewProduct = S['NewProduct'];
export type ProjectProductLink = S['ProjectProductLink'];
export type ProjectProductLinkView = S['ProjectProductLinkView'];
export type ProjectProductLinkPage = S['Page_ProjectProductLinkView'];
export type ReplaceProjectLinks = S['ReplaceProjectLinks'];
export type ProductChanges = S['ProductChanges'];
export type ProjectChanges = S['ProjectChanges'];
export type PatchProduct = S['PatchProduct'];
export type PatchProject = S['PatchProject'];
export type TeamLink = S['TeamLink'];
export type TeamRosterRow = S['TeamRosterRow'];
export type CreateTeamLink = S['CreateTeamLink'];
export type UpdateTeamLink = S['UpdateTeamLink'];
export type ContributorRow = S['ContributorRow'];
export type CreateContributor = S['CreateContributor'];
export type UpdateContributor = S['UpdateContributor'];
export type TeamContextRow = S['TeamContextRow'];
export type PersonRoleRow = S['PersonRoleRow'];
export type WorkTeamSummary = S['WorkTeamSummary'];
export type TeamSettings = S['TeamSettings'];
export type UpdateTeamSettings = S['UpdateTeamSettings'];
export type CreateWorkTeamRequest = S['CreateWorkTeamRequest'];
export type CreatedWorkTeam = S['CreatedWorkTeam'];

export type WorkProjectPage = S['Page_WorkProject'];
export type WorkProductPage = S['Page_WorkProduct'];
export type TeamRosterPage = S['Page_TeamRosterRow'];
export type ContributorPage = S['Page_ContributorRow'];
export type TeamContextPage = S['Page_TeamContextRow'];
export type PersonRolePage = S['Page_PersonRoleRow'];
export type WorkTeamPage = S['Page_WorkTeamSummary'];

export interface ListQuery {
  limit?: number;
  cursor?: string;
}

export interface RosterListQuery extends ListQuery {
  source?: string;
}

export interface WorkTeamsListQuery extends ListQuery {
  mine?: boolean;
  projectId?: string;
  productId?: string;
  q?: string;
}

export interface WorkContextsClient {
  listProjects(query?: ListQuery, signal?: AbortSignal): Promise<WorkProjectPage>;
  createProject(body: NewProject, idempotencyKey?: string, signal?: AbortSignal): Promise<WorkProject>;
  getProject(projectId: string, signal?: AbortSignal): Promise<WorkProject>;
  patchProject(
    projectId: string,
    body: PatchProject,
    signal?: AbortSignal
  ): Promise<WorkProject>;
  replaceProjectLinks(
    projectId: string,
    body: ReplaceProjectLinks,
    signal?: AbortSignal
  ): Promise<WorkProject>;
  listProjectProductLinks(
    projectId: string,
    query?: ListQuery,
    signal?: AbortSignal
  ): Promise<ProjectProductLinkPage>;
  listProducts(query?: ListQuery, signal?: AbortSignal): Promise<WorkProductPage>;
  createProduct(body: NewProduct, idempotencyKey?: string, signal?: AbortSignal): Promise<WorkProduct>;
  getProduct(productId: string, signal?: AbortSignal): Promise<WorkProduct>;
  patchProduct(
    productId: string,
    body: PatchProduct,
    signal?: AbortSignal
  ): Promise<WorkProduct>;
  listProjectTeams(
    projectId: string,
    query?: RosterListQuery,
    signal?: AbortSignal
  ): Promise<TeamRosterPage>;
  linkProjectTeam(
    projectId: string,
    body: CreateTeamLink,
    idempotencyKey?: string,
    signal?: AbortSignal
  ): Promise<TeamLink>;
  updateProjectTeam(
    projectId: string,
    teamId: string,
    body: UpdateTeamLink,
    signal?: AbortSignal
  ): Promise<TeamLink>;
  unlinkProjectTeam(
    projectId: string,
    teamId: string,
    expectedVersion: number,
    signal?: AbortSignal
  ): Promise<void>;
  listProductTeams(
    productId: string,
    query?: RosterListQuery,
    signal?: AbortSignal
  ): Promise<TeamRosterPage>;
  linkProductTeam(
    productId: string,
    body: CreateTeamLink,
    idempotencyKey?: string,
    signal?: AbortSignal
  ): Promise<TeamLink>;
  updateProductTeam(
    productId: string,
    teamId: string,
    body: UpdateTeamLink,
    signal?: AbortSignal
  ): Promise<TeamLink>;
  unlinkProductTeam(
    productId: string,
    teamId: string,
    expectedVersion: number,
    signal?: AbortSignal
  ): Promise<void>;
  listProjectContributors(
    projectId: string,
    query?: ListQuery,
    signal?: AbortSignal
  ): Promise<ContributorPage>;
  addProjectContributor(
    projectId: string,
    body: CreateContributor,
    idempotencyKey?: string,
    signal?: AbortSignal
  ): Promise<ContributorRow>;
  updateProjectContributor(
    projectId: string,
    userId: string,
    body: UpdateContributor,
    signal?: AbortSignal
  ): Promise<ContributorRow>;
  removeProjectContributor(
    projectId: string,
    userId: string,
    expectedVersion: number,
    signal?: AbortSignal
  ): Promise<void>;
  listProductContributors(
    productId: string,
    query?: ListQuery,
    signal?: AbortSignal
  ): Promise<ContributorPage>;
  addProductContributor(
    productId: string,
    body: CreateContributor,
    idempotencyKey?: string,
    signal?: AbortSignal
  ): Promise<ContributorRow>;
  updateProductContributor(
    productId: string,
    userId: string,
    body: UpdateContributor,
    signal?: AbortSignal
  ): Promise<ContributorRow>;
  removeProductContributor(
    productId: string,
    userId: string,
    expectedVersion: number,
    signal?: AbortSignal
  ): Promise<void>;
  listWorkTeams(query?: WorkTeamsListQuery, signal?: AbortSignal): Promise<WorkTeamPage>;
  createWorkTeam(
    body: CreateWorkTeamRequest,
    idempotencyKey?: string,
    signal?: AbortSignal
  ): Promise<CreatedWorkTeam>;
  listTeamContexts(
    teamId: string,
    query?: ListQuery,
    signal?: AbortSignal
  ): Promise<TeamContextPage>;
  getTeamSettings(teamId: string, signal?: AbortSignal): Promise<TeamSettings>;
  updateTeamSettings(
    teamId: string,
    body: UpdateTeamSettings,
    signal?: AbortSignal
  ): Promise<TeamSettings>;
  listPersonRoles(
    userId: string,
    query?: ListQuery,
    signal?: AbortSignal
  ): Promise<PersonRolePage>;
  pinWorkTeam(teamId: string, signal?: AbortSignal): Promise<void>;
  unpinWorkTeam(teamId: string, signal?: AbortSignal): Promise<void>;
}

const enc = encodeURIComponent;

function queryParams(
  params: Record<string, string | number | boolean | undefined | null>
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

function idempotencyHeaders(key: string | undefined): Record<string, string> {
  return { 'Idempotency-Key': key ?? randomUuid() };
}

function listPath(path: string, query: ListQuery | undefined): string {
  return `${path}${queryParams({ limit: query?.limit, cursor: query?.cursor })}`;
}

/** Typed client for Work projects, products, roster participation, contributors, and pins. */
export function createWorkContextsClient(transport: Transport): WorkContextsClient {
  const projectPath = (id: string) => `/v1/projects/${enc(id)}`;
  const productPath = (id: string) => `/v1/products/${enc(id)}`;
  const projectProductLinks = (id: string) =>
    `/v1/projects/${enc(id)}/product-links`;
  const projectTeams = (id: string) =>
    `/v1/projects/${enc(id)}/teams`;
  const productTeams = (id: string) =>
    `/v1/products/${enc(id)}/teams`;
  const projectContributors = (id: string) =>
    `/v1/projects/${enc(id)}/contributors`;
  const productContributors = (id: string) =>
    `/v1/products/${enc(id)}/contributors`;

  return {
    listProjects(query, signal) {
      return transport.request<WorkProjectPage>({
        method: 'GET',
        path: listPath('/v1/projects', query),
        signal,
      });
    },
    createProject(body, idempotencyKey, signal) {
      return transport.request<WorkProject>({
        method: 'POST',
        path: '/v1/projects',
        headers: idempotencyHeaders(idempotencyKey),
        body,
        signal,
      });
    },
    getProject(projectId, signal) {
      return transport.request<WorkProject>({
        method: 'GET',
        path: projectPath(projectId),
        signal,
      });
    },
    patchProject(projectId, body, signal) {
      return transport.request<WorkProject>({
        method: 'PATCH',
        path: projectPath(projectId),
        body,
        signal,
      });
    },
    replaceProjectLinks(projectId, body, signal) {
      return transport.request<WorkProject>({
        method: 'PUT',
        path: projectProductLinks(projectId),
        body,
        signal,
      });
    },
    listProjectProductLinks(projectId, query, signal) {
      return transport.request<ProjectProductLinkPage>({
        method: 'GET',
        path: listPath(projectProductLinks(projectId), query),
        signal,
      });
    },
    listProducts(query, signal) {
      return transport.request<WorkProductPage>({
        method: 'GET',
        path: listPath('/v1/products', query),
        signal,
      });
    },
    createProduct(body, idempotencyKey, signal) {
      return transport.request<WorkProduct>({
        method: 'POST',
        path: '/v1/products',
        headers: idempotencyHeaders(idempotencyKey),
        body,
        signal,
      });
    },
    getProduct(productId, signal) {
      return transport.request<WorkProduct>({
        method: 'GET',
        path: productPath(productId),
        signal,
      });
    },
    patchProduct(productId, body, signal) {
      return transport.request<WorkProduct>({
        method: 'PATCH',
        path: productPath(productId),
        body,
        signal,
      });
    },
    listProjectTeams(projectId, query, signal) {
      return transport.request<TeamRosterPage>({
        method: 'GET',
        path: `${projectTeams(projectId)}${queryParams({
          source: query?.source,
          limit: query?.limit,
          cursor: query?.cursor,
        })}`,
        signal,
      });
    },
    linkProjectTeam(projectId, body, idempotencyKey, signal) {
      return transport.request<TeamLink>({
        method: 'POST',
        path: projectTeams(projectId),
        headers: idempotencyHeaders(idempotencyKey),
        body,
        signal,
      });
    },
    updateProjectTeam(projectId, teamId, body, signal) {
      return transport.request<TeamLink>({
        method: 'PATCH',
        path: `${projectTeams(projectId)}/${enc(teamId)}`,
        body,
        signal,
      });
    },
    unlinkProjectTeam(projectId, teamId, expectedVersion, signal) {
      return transport.request<void>({
        method: 'DELETE',
        path: `${projectTeams(projectId)}/${enc(teamId)}${queryParams({
          expectedVersion,
        })}`,
        signal,
      });
    },
    listProductTeams(productId, query, signal) {
      return transport.request<TeamRosterPage>({
        method: 'GET',
        path: `${productTeams(productId)}${queryParams({
          source: query?.source,
          limit: query?.limit,
          cursor: query?.cursor,
        })}`,
        signal,
      });
    },
    linkProductTeam(productId, body, idempotencyKey, signal) {
      return transport.request<TeamLink>({
        method: 'POST',
        path: productTeams(productId),
        headers: idempotencyHeaders(idempotencyKey),
        body,
        signal,
      });
    },
    updateProductTeam(productId, teamId, body, signal) {
      return transport.request<TeamLink>({
        method: 'PATCH',
        path: `${productTeams(productId)}/${enc(teamId)}`,
        body,
        signal,
      });
    },
    unlinkProductTeam(productId, teamId, expectedVersion, signal) {
      return transport.request<void>({
        method: 'DELETE',
        path: `${productTeams(productId)}/${enc(teamId)}${queryParams({
          expectedVersion,
        })}`,
        signal,
      });
    },
    listProjectContributors(projectId, query, signal) {
      return transport.request<ContributorPage>({
        method: 'GET',
        path: listPath(projectContributors(projectId), query),
        signal,
      });
    },
    addProjectContributor(projectId, body, idempotencyKey, signal) {
      return transport.request<ContributorRow>({
        method: 'POST',
        path: projectContributors(projectId),
        headers: idempotencyHeaders(idempotencyKey),
        body,
        signal,
      });
    },
    updateProjectContributor(projectId, userId, body, signal) {
      return transport.request<ContributorRow>({
        method: 'PATCH',
        path: `${projectContributors(projectId)}/${enc(userId)}`,
        body,
        signal,
      });
    },
    removeProjectContributor(projectId, userId, expectedVersion, signal) {
      return transport.request<void>({
        method: 'DELETE',
        path: `${projectContributors(projectId)}/${enc(userId)}${queryParams({
          expectedVersion,
        })}`,
        signal,
      });
    },
    listProductContributors(productId, query, signal) {
      return transport.request<ContributorPage>({
        method: 'GET',
        path: listPath(productContributors(productId), query),
        signal,
      });
    },
    addProductContributor(productId, body, idempotencyKey, signal) {
      return transport.request<ContributorRow>({
        method: 'POST',
        path: productContributors(productId),
        headers: idempotencyHeaders(idempotencyKey),
        body,
        signal,
      });
    },
    updateProductContributor(productId, userId, body, signal) {
      return transport.request<ContributorRow>({
        method: 'PATCH',
        path: `${productContributors(productId)}/${enc(userId)}`,
        body,
        signal,
      });
    },
    removeProductContributor(productId, userId, expectedVersion, signal) {
      return transport.request<void>({
        method: 'DELETE',
        path: `${productContributors(productId)}/${enc(userId)}${queryParams({
          expectedVersion,
        })}`,
        signal,
      });
    },
    listWorkTeams(query, signal) {
      return transport.request<WorkTeamPage>({
        method: 'GET',
        path: `/v1/work-teams${queryParams({
          mine: query?.mine,
          projectId: query?.projectId,
          productId: query?.productId,
          q: query?.q,
          limit: query?.limit,
          cursor: query?.cursor,
        })}`,
        signal,
      });
    },
    createWorkTeam(body, idempotencyKey, signal) {
      return transport.request<CreatedWorkTeam>({
        method: 'POST',
        path: '/v1/work-teams',
        headers: idempotencyHeaders(idempotencyKey),
        body,
        signal,
      });
    },
    listTeamContexts(teamId, query, signal) {
      return transport.request<TeamContextPage>({
        method: 'GET',
        path: listPath(`/v1/work-teams/${enc(teamId)}/contexts`, query),
        signal,
      });
    },
    getTeamSettings(teamId, signal) {
      return transport.request<TeamSettings>({
        method: 'GET',
        path: `/v1/work-teams/${enc(teamId)}/settings`,
        signal,
      });
    },
    updateTeamSettings(teamId, body, signal) {
      return transport.request<TeamSettings>({
        method: 'PATCH',
        path: `/v1/work-teams/${enc(teamId)}/settings`,
        body,
        signal,
      });
    },
    listPersonRoles(userId, query, signal) {
      return transport.request<PersonRolePage>({
        method: 'GET',
        path: listPath(`/v1/work-people/${enc(userId)}/roles`, query),
        signal,
      });
    },
    pinWorkTeam(teamId, signal) {
      return transport.request<void>({
        method: 'PUT',
        path: `/v1/me/work-team-pins/${enc(teamId)}`,
        signal,
      });
    },
    unpinWorkTeam(teamId, signal) {
      return transport.request<void>({
        method: 'DELETE',
        path: `/v1/me/work-team-pins/${enc(teamId)}`,
        signal,
      });
    },
  };
}
