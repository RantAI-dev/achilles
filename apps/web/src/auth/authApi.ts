import type { Transport } from '../api/http';
import type { components } from '../api/schema.gen';

export type MeResponse = components['schemas']['MeResponse'];
export type LoginRequest = components['schemas']['LoginRequest'];
export type AcceptInviteRequest = components['schemas']['AcceptInviteRequest'];
export type ConfirmPasswordResetRequest = components['schemas']['ConfirmPasswordResetRequest'];

export function fetchMe(transport: Transport, signal?: AbortSignal): Promise<MeResponse> {
  return transport.request<MeResponse>({ method: 'GET', path: '/v1/auth/me', signal });
}

export function login(transport: Transport, body: LoginRequest): Promise<MeResponse> {
  return transport.request<MeResponse>({ method: 'POST', path: '/v1/auth/login', body });
}

export function logout(transport: Transport): Promise<void> {
  return transport.request<void>({ method: 'POST', path: '/v1/auth/logout' });
}

export function acceptInvite(transport: Transport, body: AcceptInviteRequest): Promise<MeResponse> {
  return transport.request<MeResponse>({
    method: 'POST',
    path: '/v1/auth/invites/accept',
    body,
  });
}

export function confirmPasswordReset(
  transport: Transport,
  body: ConfirmPasswordResetRequest
): Promise<void> {
  return transport.request<void>({
    method: 'POST',
    path: '/v1/auth/password-resets/confirm',
    body,
  });
}
