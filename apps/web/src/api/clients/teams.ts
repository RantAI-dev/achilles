import type { Transport } from '../http';
import type { components } from '../schema.gen';
import { fetchAllPages } from './pages';

export type TeamResponse = components['schemas']['TeamResponse'];
export type CreateTeamRequest = components['schemas']['CreateTeamRequest'];
export type PatchTeamRequest = components['schemas']['PatchTeamRequest'];
export type TeamMemberResponse = components['schemas']['TeamMemberResponse'];
export type AddTeamMemberRequest = components['schemas']['AddTeamMemberRequest'];

export function listTeams(t: Transport, signal?: AbortSignal): Promise<TeamResponse[]> {
  return fetchAllPages<TeamResponse>(t, '/v1/teams', 200, signal);
}

export function createTeam(t: Transport, body: CreateTeamRequest, idempotencyKey?: string): Promise<TeamResponse> {
  const headers = idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined;
  return t.request<TeamResponse>({
    method: 'POST',
    path: '/v1/teams',
    headers,
    body,
  });
}

export function getTeam(t: Transport, teamId: string, signal?: AbortSignal): Promise<TeamResponse> {
  return t.request<TeamResponse>({
    method: 'GET',
    path: `/v1/teams/${encodeURIComponent(teamId)}`,
    signal,
  });
}

export function updateTeam(
  t: Transport,
  teamId: string,
  body: PatchTeamRequest
): Promise<TeamResponse> {
  return t.request<TeamResponse>({
    method: 'PATCH',
    path: `/v1/teams/${encodeURIComponent(teamId)}`,
    body,
  });
}

export function deleteTeam(t: Transport, teamId: string): Promise<void> {
  return t.request<void>({
    method: 'DELETE',
    path: `/v1/teams/${encodeURIComponent(teamId)}`,
  });
}

export function listTeamMembers(
  t: Transport,
  teamId: string,
  signal?: AbortSignal
): Promise<TeamMemberResponse[]> {
  return fetchAllPages<TeamMemberResponse>(
    t,
    `/v1/teams/${encodeURIComponent(teamId)}/members`,
    200,
    signal
  );
}

export function addTeamMember(
  t: Transport,
  teamId: string,
  body: AddTeamMemberRequest
): Promise<TeamMemberResponse> {
  return t.request<TeamMemberResponse>({
    method: 'POST',
    path: `/v1/teams/${encodeURIComponent(teamId)}/members`,
    body,
  });
}

export function removeTeamMember(t: Transport, teamId: string, userId: string): Promise<void> {
  return t.request<void>({
    method: 'DELETE',
    path: `/v1/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`,
  });
}
