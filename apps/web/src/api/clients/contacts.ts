import type { Transport } from '../http';
import type { components } from '../schema.gen';
import { fetchAllPages } from './pages';

export type DirectoryEntryResponse = components['schemas']['DirectoryEntryResponse'];
export type ExternalContact = components['schemas']['ExternalContact'];
export type ExternalContactStatus = components['schemas']['ExternalContactStatus'];
export type ExternalContactDirection = components['schemas']['ExternalContactDirection'];
export type CreateExternalContactRequest = components['schemas']['CreateExternalContactRequest'];
export type PatchMemberProfileRequest = components['schemas']['PatchMemberProfileRequest'];
export type WorkingHours = components['schemas']['WorkingHours'];

export function listDirectory(
  t: Transport,
  signal?: AbortSignal
): Promise<DirectoryEntryResponse[]> {
  return fetchAllPages<DirectoryEntryResponse>(t, '/v1/contacts/directory', 200, signal);
}

export function getDirectoryEntry(
  t: Transport,
  userId: string,
  signal?: AbortSignal
): Promise<DirectoryEntryResponse> {
  return t.request<DirectoryEntryResponse>({
    method: 'GET',
    path: `/v1/contacts/directory/${encodeURIComponent(userId)}`,
    signal,
  });
}

/** Sets a member's department, job title, time zone and working hours (org admins and owners). */
export function updateMemberProfile(
  t: Transport,
  userId: string,
  body: PatchMemberProfileRequest
): Promise<DirectoryEntryResponse> {
  return t.request<DirectoryEntryResponse>({
    method: 'PATCH',
    path: `/v1/admin/users/${encodeURIComponent(userId)}/profile`,
    body,
  });
}

export function listExternalContacts(
  t: Transport,
  signal?: AbortSignal
): Promise<ExternalContact[]> {
  return fetchAllPages<ExternalContact>(t, '/v1/contacts/external', 200, signal);
}

export function requestExternalContact(
  t: Transport,
  body: CreateExternalContactRequest
): Promise<ExternalContact> {
  return t.request<ExternalContact>({
    method: 'POST',
    path: '/v1/contacts/external',
    body,
  });
}

export function acceptExternalContact(t: Transport, id: string): Promise<ExternalContact> {
  return t.request<ExternalContact>({
    method: 'POST',
    path: `/v1/contacts/external/${encodeURIComponent(id)}/accept`,
  });
}

export function blockExternalContact(t: Transport, id: string): Promise<ExternalContact> {
  return t.request<ExternalContact>({
    method: 'POST',
    path: `/v1/contacts/external/${encodeURIComponent(id)}/block`,
  });
}

export function deleteExternalContact(t: Transport, id: string): Promise<void> {
  return t.request<void>({
    method: 'DELETE',
    path: `/v1/contacts/external/${encodeURIComponent(id)}`,
  });
}
