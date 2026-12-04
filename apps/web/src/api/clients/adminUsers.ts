import type { Transport } from '../http';
import type { components } from '../schema.gen';
import { fetchAllPages } from './pages';

export type AdminUserResponse = components['schemas']['AdminUserResponse'];
export type InviteUserRequest = components['schemas']['InviteUserRequest'];
export type SetManagerRequest = components['schemas']['SetManagerRequest'];

export function listAdminUsers(t: Transport, signal?: AbortSignal): Promise<AdminUserResponse[]> {
  return fetchAllPages<AdminUserResponse>(t, '/v1/admin/users', 200, signal);
}

export function inviteUser(t: Transport, body: InviteUserRequest): Promise<AdminUserResponse> {
  return t.request<AdminUserResponse>({
    method: 'POST',
    path: '/v1/admin/users/invites',
    body,
  });
}

export function setUserManager(
  t: Transport,
  userId: string,
  body: SetManagerRequest
): Promise<AdminUserResponse> {
  return t.request<AdminUserResponse>({
    method: 'PATCH',
    path: `/v1/admin/users/${encodeURIComponent(userId)}`,
    body,
  });
}

export function deactivateUser(t: Transport, userId: string): Promise<AdminUserResponse> {
  return t.request<AdminUserResponse>({
    method: 'POST',
    path: `/v1/admin/users/${encodeURIComponent(userId)}/deactivate`,
  });
}

export function reactivateUser(t: Transport, userId: string): Promise<AdminUserResponse> {
  return t.request<AdminUserResponse>({
    method: 'POST',
    path: `/v1/admin/users/${encodeURIComponent(userId)}/reactivate`,
  });
}

export function issuePasswordReset(t: Transport, userId: string): Promise<void> {
  return t.request<void>({
    method: 'POST',
    path: `/v1/admin/users/${encodeURIComponent(userId)}/password-reset`,
  });
}

export function resendInvite(t: Transport, userId: string): Promise<void> {
  return t.request<void>({
    method: 'POST',
    path: `/v1/admin/users/${encodeURIComponent(userId)}/resend-invite`,
  });
}
