import type { Transport } from '../http';
import type { components } from '../schema.gen';
import { fetchAllPages } from './pages';

export type MeetingResponse = components['schemas']['MeetingResponse'];
export type MeetingDetail = components['schemas']['MeetingDetailResponse'];
export type MeetingParticipant = components['schemas']['MeetingParticipantResponse'];
export type CreateMeetingRequest = components['schemas']['CreateMeetingRequest'];
export type PatchMeetingRequest = components['schemas']['PatchMeetingRequest'];
export type JoinMeetingResponse = components['schemas']['JoinMeetingResponseSchema'];
/** Hand-typed until the server's OpenAPI document carries the add route (POST /v1/meetings/{id}/participants). */
export interface AddParticipantsRequest {
  userIds: string[];
}

const base = (id: string) => `/v1/meetings/${encodeURIComponent(id)}`;
const participantPath = (id: string, userId: string, action: string) =>
  `${base(id)}/participants/${encodeURIComponent(userId)}/${action}`;

export function listMeetings(t: Transport, signal?: AbortSignal): Promise<MeetingResponse[]> {
  return fetchAllPages<MeetingResponse>(t, '/v1/meetings', 100, signal);
}

export function getMeeting(t: Transport, id: string, signal?: AbortSignal): Promise<MeetingDetail> {
  return t.request<MeetingDetail>({ method: 'GET', path: base(id), signal });
}

export function createMeeting(t: Transport, body: CreateMeetingRequest): Promise<MeetingDetail> {
  return t.request<MeetingDetail>({ method: 'POST', path: '/v1/meetings', body });
}

export function patchMeeting(t: Transport, id: string, body: PatchMeetingRequest): Promise<MeetingDetail> {
  return t.request<MeetingDetail>({ method: 'PATCH', path: base(id), body });
}

/** Mints a 60 s LiveKit token; call it right before connecting, never ahead of time. */
export function joinMeeting(t: Transport, id: string): Promise<JoinMeetingResponse> {
  return t.request<JoinMeetingResponse>({ method: 'POST', path: `${base(id)}/join`, body: {} });
}

/** Adds active org members to a meeting the caller hosts; answers the detail, as admit does. */
export function addParticipants(t: Transport, id: string, userIds: string[]): Promise<MeetingDetail> {
  const body: AddParticipantsRequest = { userIds };
  return t.request<MeetingDetail>({ method: 'POST', path: `${base(id)}/participants`, body });
}

export function admitParticipant(t: Transport, id: string, userId: string): Promise<MeetingDetail> {
  return t.request<MeetingDetail>({ method: 'POST', path: participantPath(id, userId, 'admit'), body: {} });
}

export function denyParticipant(t: Transport, id: string, userId: string): Promise<MeetingDetail> {
  return t.request<MeetingDetail>({ method: 'POST', path: participantPath(id, userId, 'deny'), body: {} });
}

export function kickParticipant(t: Transport, id: string, userId: string): Promise<MeetingDetail> {
  return t.request<MeetingDetail>({ method: 'POST', path: participantPath(id, userId, 'kick'), body: {} });
}

export function muteParticipant(t: Transport, id: string, userId: string): Promise<void> {
  return t.request<void>({ method: 'POST', path: participantPath(id, userId, 'mute'), body: {} });
}

export function muteAll(t: Transport, id: string): Promise<void> {
  return t.request<void>({ method: 'POST', path: `${base(id)}/mute-all`, body: {} });
}

export function endMeeting(t: Transport, id: string): Promise<MeetingDetail> {
  return t.request<MeetingDetail>({ method: 'POST', path: `${base(id)}/end`, body: {} });
}
