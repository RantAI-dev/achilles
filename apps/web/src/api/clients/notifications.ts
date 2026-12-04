import type { Transport } from '../http';
import type { components } from '../schema.gen';

export type NotificationResponse = components['schemas']['NotificationResponse'];
export type NotificationPageResponse = components['schemas']['NotificationPageResponse'];
export type NotificationTargetResponse = components['schemas']['NotificationTargetResponse'];
export type NotificationSettingsResponse = components['schemas']['NotificationSettingsResponse'];
export type UpdateNotificationSettingsRequest =
  components['schemas']['UpdateNotificationSettingsRequest'];
export type ReadAllNotificationsRequest = components['schemas']['ReadAllNotificationsRequest'];
export type UnreadCountResponse = components['schemas']['UnreadCountResponse'];

const enc = encodeURIComponent;

export interface ListNotificationsParams {
  limit?: number;
  cursor?: string;
  unreadOnly?: boolean;
}

export function listNotifications(
  t: Transport,
  params: ListNotificationsParams = {},
  signal?: AbortSignal
): Promise<NotificationPageResponse> {
  const query = new URLSearchParams();
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.cursor !== undefined) query.set('cursor', params.cursor);
  if (params.unreadOnly !== undefined) query.set('unreadOnly', String(params.unreadOnly));
  const qs = query.toString();
  return t.request<NotificationPageResponse>({
    method: 'GET',
    path: `/v1/notifications${qs ? `?${qs}` : ''}`,
    signal,
  });
}

export function getUnreadNotificationCount(
  t: Transport,
  signal?: AbortSignal
): Promise<UnreadCountResponse> {
  return t.request<UnreadCountResponse>({
    method: 'GET',
    path: '/v1/notifications/unread-count',
    signal,
  });
}

export function markNotificationRead(t: Transport, id: string): Promise<void> {
  return t.request<void>({
    method: 'POST',
    path: `/v1/notifications/${enc(id)}/read`,
  });
}

export function markAllNotificationsRead(
  t: Transport,
  upToOccurredAt: string | null
): Promise<UnreadCountResponse> {
  const body: ReadAllNotificationsRequest = { upToOccurredAt };
  return t.request<UnreadCountResponse>({
    method: 'POST',
    path: '/v1/notifications/read-all',
    body,
  });
}

export function getNotificationSettings(
  t: Transport,
  signal?: AbortSignal
): Promise<NotificationSettingsResponse> {
  return t.request<NotificationSettingsResponse>({
    method: 'GET',
    path: '/v1/notification-settings',
    signal,
  });
}

export function putNotificationSettings(
  t: Transport,
  body: UpdateNotificationSettingsRequest
): Promise<NotificationSettingsResponse> {
  return t.request<NotificationSettingsResponse>({
    method: 'PUT',
    path: '/v1/notification-settings',
    body,
  });
}
