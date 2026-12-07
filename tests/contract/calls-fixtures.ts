// Helpers for the W3-7 calls suite (docs/calendar-meetings.md "Calls"). Written by the lead before
// the build.
import { expect } from "bun:test";

import type { ContractTarget } from "./harness.ts";
import { api, json, type Person } from "./org-fixtures.ts";
import type { Frame, Socket } from "./ws-fixtures.ts";

export type CallState = "ringing" | "active" | "ended";
export type ParticipantState = "ringing" | "joined" | "declined" | "missed" | "left" | "revoked";

export interface CallParticipant {
  userId: string;
  state: ParticipantState;
  joinedAt: string | null;
  leftAt: string | null;
}

export interface CallSnapshot {
  id: string;
  meetingId: string;
  conversationId: string;
  mediaKind: "audio" | "video";
  scope: "direct" | "group";
  state: CallState;
  isRingingGroup: boolean;
  initiatorId: string;
  ringExpiresAt: string | null;
  answeredAt: string | null;
  endedAt: string | null;
  endReason: string | null;
  createdAt: string;
  updatedAt: string;
  participants: CallParticipant[];
}

export interface Call extends CallSnapshot {
  myState: ParticipantState | null;
  isSilent: boolean;
}

export const SNAPSHOT_KEYS = [
  "answeredAt", "conversationId", "createdAt", "endReason", "endedAt", "id", "initiatorId", "isRingingGroup",
  "mediaKind", "meetingId", "participants", "ringExpiresAt", "scope", "state", "updatedAt",
];
export const CALL_KEYS = [...SNAPSHOT_KEYS, "isSilent", "myState"].sort();
export const PARTICIPANT_KEYS = ["joinedAt", "leftAt", "state", "userId"];
export const ACTIVE_CALL_KEYS = [
  "id", "initiatorId", "isRingingGroup", "isSilent", "joinedCount", "mediaKind", "meetingId", "myState",
  "ringExpiresAt", "scope", "state",
].sort();

export function startCall(
  target: ContractTarget,
  who: Person,
  conversationId: string,
  clientId: string = crypto.randomUUID(),
  mediaKind: "audio" | "video" = "audio",
): Promise<Response> {
  return api(target, "POST", "/v1/calls", { cookie: who.cookie, body: { conversationId, mediaKind, clientId } });
}

export async function start(
  target: ContractTarget,
  who: Person,
  conversationId: string,
  mediaKind: "audio" | "video" = "audio",
): Promise<Call> {
  return json<Call>(await startCall(target, who, conversationId, crypto.randomUUID(), mediaKind), 201);
}

export function action(target: ContractTarget, who: Person, callId: string, verb: "accept" | "decline" | "cancel" | "leave", body?: unknown): Promise<Response> {
  return api(target, "POST", `/v1/calls/${callId}/${verb}`, { cookie: who.cookie, body });
}

export function accept(target: ContractTarget, who: Person, callId: string, clientId: string): Promise<Response> {
  return action(target, who, callId, "accept", { clientId });
}

export async function getCall(target: ContractTarget, who: Person, callId: string): Promise<Call> {
  return json<Call>(await api(target, "GET", `/v1/calls/${callId}`, { cookie: who.cookie }), 200);
}

export async function activeCalls(target: ContractTarget, who: Person): Promise<Call[]> {
  const page = await json<{ data: Call[]; nextCursor: string | null }>(
    await api(target, "GET", "/v1/calls/active", { cookie: who.cookie }),
    200,
  );
  expect(page.nextCursor).toBeNull();
  return page.data;
}

export function meetingJoin(target: ContractTarget, who: Person, meetingId: string): Promise<Response> {
  return api(target, "POST", `/v1/meetings/${meetingId}/join`, { cookie: who.cookie, body: {} });
}

export function isCallEvent(type: string, callId?: string): (frame: Frame) => boolean {
  return (frame) => {
    if (frame.type !== "event") return false;
    const event = frame.event as { type: string; data: Record<string, unknown> };
    if (event.type !== type) return false;
    if (callId === undefined) return true;
    const data = event.data as { callId?: string; call?: { id: string } };
    return data.callId === callId || data.call?.id === callId;
  };
}

/** The `data` of the next `type` event about `callId` on `socket`. */
export async function nextCallEvent<T = Record<string, unknown>>(socket: Socket, type: string, callId?: string, timeoutMs = 5000): Promise<T> {
  const frame = await socket.next(isCallEvent(type, callId), timeoutMs);
  return (frame.event as { data: T }).data;
}

/** Call events of `type` already received on `socket`, without waiting. */
export function callEvents(socket: Socket, type: string): Frame[] {
  return socket.frames.filter(isCallEvent(type));
}

export function participantOf(call: CallSnapshot, userId: string): CallParticipant | undefined {
  return call.participants.find((p) => p.userId === userId);
}
