// Helpers for the W2-2 notification suites. Notifications are made by the server's outbox consumer
// (polling every 500 ms) or by the demo transport at once, so reads wait with `waitForNotifications`.
import { expect } from "bun:test";

import type { ContractTarget } from "./harness.ts";
import { api, json, type Person } from "./org-fixtures.ts";
import type { Frame, Socket } from "./ws-fixtures.ts";

export interface NotificationTarget {
  type: string;
  id: string;
  parentId: string | null;
}

export interface Notification {
  id: string;
  recipientId: string;
  kind: string;
  source: string;
  actorId: string | null;
  target: NotificationTarget | null;
  preview: string | null;
  count: number;
  isRead: boolean;
  readAt: string | null;
  isSilent: boolean;
  isRestricted: boolean;
  occurredAt: string;
  createdAt: string;
}

export const NOTIFICATION_KEYS = [
  "actorId",
  "count",
  "createdAt",
  "id",
  "isRead",
  "isRestricted",
  "isSilent",
  "kind",
  "occurredAt",
  "preview",
  "readAt",
  "recipientId",
  "source",
  "target",
];

export interface Settings {
  isDndEnabled: boolean;
  dndEndsAt: string | null;
  isDndActive: boolean;
}

export function listPage(target: ContractTarget, who: Person, query = ""): Promise<Response> {
  return api(target, "GET", `/v1/notifications${query}`, { cookie: who.cookie });
}

/** Every notification of `who`, following nextCursor. */
export async function listAllNotifications(target: ContractTarget, who: Person, query = ""): Promise<Notification[]> {
  const all: Notification[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page++) {
    const sep = query === "" ? "?" : "&";
    const q = cursor === null ? query : `${query}${sep}cursor=${encodeURIComponent(cursor)}`;
    const body = await json<{ data: Notification[]; nextCursor: string | null }>(await listPage(target, who, q), 200);
    all.push(...body.data);
    cursor = body.nextCursor;
    if (cursor === null) return all;
  }
  throw new Error("notification pages did not end");
}

/** Polls `who`'s list until `done` holds, or fails after `timeoutMs`. */
export async function waitForNotifications(
  target: ContractTarget,
  who: Person,
  done: (list: Notification[]) => boolean,
  timeoutMs = 8000,
): Promise<Notification[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const list = await listAllNotifications(target, who);
    if (done(list)) return list;
    if (Date.now() > deadline) throw new Error(`notifications did not settle within ${timeoutMs} ms: ${JSON.stringify(list)}`);
    await Bun.sleep(150);
  }
}

/**
 * Waits long enough for the server's consumer to have run at least twice (500 ms poll). Kept
 * for HTTP-list absence checks not already bounded by a later consumer row: a sentinel
 * notification to another user bounds such a check through the consumer's global cursor
 * order (see notifications-guests N9), while a sentinel to the same user would change the
 * list being asserted on. Socket-frame absence must use a sentinel instead: a notification
 * frame on the checked socket, or a chat sentinel via `deliverSentinel` for dispatcher frames.
 */
export async function settle(target: ContractTarget): Promise<void> {
  if (target.name === "server") await Bun.sleep(1500);
}

export async function unreadCount(target: ContractTarget, who: Person): Promise<number> {
  const body = await json<{ unreadCount: number }>(
    await api(target, "GET", "/v1/notifications/unread-count", { cookie: who.cookie }),
    200,
  );
  return body.unreadCount;
}

export function markOneRead(target: ContractTarget, who: Person, id: string): Promise<Response> {
  return api(target, "POST", `/v1/notifications/${id}/read`, { cookie: who.cookie });
}

export function markAllRead(target: ContractTarget, who: Person, upToOccurredAt: string | null): Promise<Response> {
  return api(target, "POST", "/v1/notifications/read-all", { cookie: who.cookie, body: { upToOccurredAt } });
}

export function getSettings(target: ContractTarget, who: Person): Promise<Response> {
  return api(target, "GET", "/v1/notification-settings", { cookie: who.cookie });
}

export function putSettings(target: ContractTarget, who: Person, body: unknown): Promise<Response> {
  return api(target, "PUT", "/v1/notification-settings", { cookie: who.cookie, body });
}

export async function enableDnd(target: ContractTarget, who: Person): Promise<void> {
  const body = await json<Settings>(await putSettings(target, who, { isDndEnabled: true, dndEndsAt: null }), 200);
  expect(body).toEqual({ isDndEnabled: true, dndEndsAt: null, isDndActive: true });
}

export function isNotificationEvent(type: string): (frame: Frame) => boolean {
  return (frame) => frame.type === "event" && (frame.event as { type: string }).type === type;
}

export interface NotificationEvent {
  type: string;
  tenantId: string;
  data: { notification: Notification; unreadCount: number };
}

export async function nextNotificationEvent(socket: Socket, type: string, timeoutMs = 8000): Promise<NotificationEvent> {
  const frame = await socket.next(isNotificationEvent(type), timeoutMs);
  return frame.event as NotificationEvent;
}

/** Waits for the `notification.created` frame carrying exactly this notification id. Matching
 * by id, not only by type, keeps a leaked frame for another notification buffered for the
 * absence assertion that follows. */
export async function nextNotificationById(socket: Socket, notificationId: string, timeoutMs = 8000): Promise<NotificationEvent> {
  const frame = await socket.next(
    (f) =>
      f.type === "event" &&
      (f.event as NotificationEvent).type === "notification.created" &&
      (f.event as NotificationEvent).data.notification.id === notificationId,
    timeoutMs,
  );
  return frame.event as NotificationEvent;
}

/** Frames of `socket` that mention any notification event at all. */
export function notificationFrames(socket: Socket): Frame[] {
  return socket.frames.filter(
    (f) => f.type === "event" && (f.event as { type: string }).type.startsWith("notification."),
  );
}
