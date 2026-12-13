// Shared helpers for the meeting chat contract suites.
import { expect } from "bun:test";

import { freshIp, WEB_ORIGIN } from "./fixtures.ts";
import { type ContractTarget, expectCamelCaseKeys } from "./harness.ts";
import type { MeetingDetail } from "./meetings-fixtures.ts";
import { api, json, type Person } from "./org-fixtures.ts";
import type { Socket } from "./ws-fixtures.ts";

export interface MeetingMessage {
  id: string;
  meetingId: string;
  sessionNumber: number;
  seq: number;
  senderId: string;
  body: string;
  createdAt: string;
}

export interface MeetingMessagePage {
  data: MeetingMessage[];
  nextCursor: string | null;
}

export const INSTANT_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export const MESSAGE_KEYS = ["body", "createdAt", "id", "meetingId", "senderId", "seq", "sessionNumber"];
export const PAGE_KEYS = ["data", "nextCursor"];

export function postMeetingMsg(
  target: ContractTarget,
  who: Person | null,
  meetingId: string,
  opts: { body?: unknown; rawBody?: string; key?: string | null; contentType?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = { "x-forwarded-for": freshIp(), origin: WEB_ORIGIN };
  if (who !== null) headers.cookie = `achilles_session=${who.cookie}`;
  if (opts.key !== null) headers["idempotency-key"] = opts.key ?? crypto.randomUUID();
  let body: string | undefined;
  if (opts.rawBody !== undefined) {
    headers["content-type"] = opts.contentType ?? "application/json";
    body = opts.rawBody;
  } else if (opts.body !== undefined) {
    headers["content-type"] = opts.contentType ?? "application/json";
    body = JSON.stringify(opts.body);
  } else if (opts.contentType !== undefined) {
    headers["content-type"] = opts.contentType;
  }
  return target.fetch(`/v1/meetings/${meetingId}/messages`, { method: "POST", headers, body });
}

export async function sendMsg(
  target: ContractTarget,
  who: Person,
  meetingId: string,
  body: string,
  key = crypto.randomUUID(),
): Promise<MeetingMessage> {
  const msg = await json<MeetingMessage>(
    await postMeetingMsg(target, who, meetingId, { body: { body }, key }),
    201,
  );
  expectCamelCaseKeys(msg);
  expect(Object.keys(msg).sort()).toEqual(MESSAGE_KEYS);
  expect(msg.createdAt).toMatch(INSTANT_AT);
  return msg;
}

export async function listMsgs(
  target: ContractTarget,
  who: Person,
  meetingId: string,
  query = "",
): Promise<MeetingMessagePage> {
  const path = query ? `/v1/meetings/${meetingId}/messages?${query}` : `/v1/meetings/${meetingId}/messages`;
  const page = await json<MeetingMessagePage>(await api(target, "GET", path, { cookie: who.cookie }), 200);
  expectCamelCaseKeys(page);
  expect(Object.keys(page).sort()).toEqual(PAGE_KEYS);
  return page;
}

export async function patchMeeting(
  target: ContractTarget,
  host: Person,
  meetingId: string,
  body: Record<string, unknown>,
): Promise<MeetingDetail> {
  return json<MeetingDetail>(
    await api(target, "PATCH", `/v1/meetings/${meetingId}`, { cookie: host.cookie, body }),
    200,
  );
}

export async function postHostAction(
  target: ContractTarget,
  host: Person,
  path: string,
  body: Record<string, unknown> = {},
): Promise<MeetingDetail> {
  return json<MeetingDetail>(await api(target, "POST", path, { cookie: host.cookie, body }), 200);
}

export async function nextMeetingEvent<T extends Record<string, unknown>>(
  socket: Socket,
  eventType: string,
  meetingId: string,
): Promise<T> {
  const frame = await socket.next(
    (f) =>
      f.type === "event" &&
      (f.event as { type?: string; data?: { meetingId?: string } }).type === eventType &&
      (f.event as { data?: { meetingId?: string } }).data?.meetingId === meetingId,
    5000,
  );
  return (frame.event as { data: T }).data;
}
