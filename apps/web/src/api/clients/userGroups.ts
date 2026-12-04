import type { Transport } from '../http';
import type { components } from '../schema.gen';
import type { DirectoryEntryResponse } from './contacts';
import { fetchAllPages } from './pages';

export type UserGroupResponse = components['schemas']['UserGroupResponse'];
export type CreateUserGroupRequest = components['schemas']['CreateUserGroupRequest'];
export type PatchUserGroupRequest = components['schemas']['PatchUserGroupRequest'];

export function listUserGroups(t: Transport, signal?: AbortSignal): Promise<UserGroupResponse[]> {
  return fetchAllPages<UserGroupResponse>(t, '/v1/user-groups', 200, signal);
}

export function createUserGroup(t: Transport, body: CreateUserGroupRequest): Promise<UserGroupResponse> {
  return t.request<UserGroupResponse>({ method: 'POST', path: '/v1/user-groups', body });
}

export function updateUserGroup(
  t: Transport,
  groupId: string,
  body: PatchUserGroupRequest
): Promise<UserGroupResponse> {
  return t.request<UserGroupResponse>({
    method: 'PATCH',
    path: `/v1/user-groups/${encodeURIComponent(groupId)}`,
    body,
  });
}

export function deleteUserGroup(t: Transport, groupId: string): Promise<void> {
  return t.request<void>({ method: 'DELETE', path: `/v1/user-groups/${encodeURIComponent(groupId)}` });
}

/** Resolves a group to its active members: the set an @mention or a bulk grant reaches. */
export function listUserGroupMembers(
  t: Transport,
  groupId: string,
  signal?: AbortSignal
): Promise<DirectoryEntryResponse[]> {
  return fetchAllPages<DirectoryEntryResponse>(
    t,
    `/v1/user-groups/${encodeURIComponent(groupId)}/members`,
    200,
    signal
  );
}

export function addUserGroupMember(
  t: Transport,
  groupId: string,
  userId: string
): Promise<DirectoryEntryResponse> {
  return t.request<DirectoryEntryResponse>({
    method: 'POST',
    path: `/v1/user-groups/${encodeURIComponent(groupId)}/members`,
    body: { userId },
  });
}

export function removeUserGroupMember(t: Transport, groupId: string, userId: string): Promise<void> {
  return t.request<void>({
    method: 'DELETE',
    path: `/v1/user-groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(userId)}`,
  });
}
