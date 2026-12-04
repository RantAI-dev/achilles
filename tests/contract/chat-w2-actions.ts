// Helpers for the W2-1 PR2 suites: replies, reactions, pins, and the events they emit (docs/chat.md
// "W2-1 additions (PR2)"). Every call goes through the real session cookie and Origin guard.
import { expect } from "bun:test";

import type { ContractTarget } from "./harness.ts";
import { api, json, type Person } from "./org-fixtures.ts";
import { key, type Message, type Page, type Reaction, send } from "./chat-fixtures.ts";
import type { Frame, Socket } from "./ws-fixtures.ts";

export interface ReactionSet {
  messageId: string;
  reactions: Reaction[];
  rev: number;
}

export interface ChatEvent {
  id: string;
  type: string;
  tenantId: string;
  data: Record<string, unknown>;
}

/** POST a reply to `threadRootId` (any JSON value, so tests can send bad ids). */
export function reply(
  target: ContractTarget,
  who: Person,
  conversationId: string,
  threadRootId: unknown,
  body: string,
  idempotencyKey: string = key(),
): Promise<Response> {
  return send(target, who, conversationId, { body, threadRootId }, idempotencyKey);
}

/** Posts a reply and returns it. */
export async function replyOk(target: ContractTarget, who: Person, conversationId: string, rootId: string, body: string): Promise<Message> {
  return json<Message>(await reply(target, who, conversationId, rootId, body), 201);
}

/** The reaction path with `emoji` percent-encoded; `raw` skips the encoding for malformed cases. */
export function reactionPath(conversationId: string, messageId: string, emoji: string, raw = false): string {
  return `/v1/conversations/${conversationId}/messages/${messageId}/reactions/${raw ? emoji : encodeURIComponent(emoji)}`;
}

export function react(target: ContractTarget, who: Person, conversationId: string, messageId: string, emoji: string, raw = false): Promise<Response> {
  return api(target, "PUT", reactionPath(conversationId, messageId, emoji, raw), { cookie: who.cookie });
}

export function unreact(target: ContractTarget, who: Person, conversationId: string, messageId: string, emoji: string): Promise<Response> {
  return api(target, "DELETE", reactionPath(conversationId, messageId, emoji), { cookie: who.cookie });
}

export async function reactOk(target: ContractTarget, who: Person, conversationId: string, messageId: string, emoji: string): Promise<ReactionSet> {
  return json<ReactionSet>(await react(target, who, conversationId, messageId, emoji), 200);
}

export function pin(target: ContractTarget, who: Person, conversationId: string, messageId: string): Promise<Response> {
  return api(target, "PUT", `/v1/conversations/${conversationId}/messages/${messageId}/pin`, { cookie: who.cookie });
}

export function unpin(target: ContractTarget, who: Person, conversationId: string, messageId: string): Promise<Response> {
  return api(target, "DELETE", `/v1/conversations/${conversationId}/messages/${messageId}/pin`, { cookie: who.cookie });
}

export function getMessage(target: ContractTarget, who: Person, conversationId: string, messageId: string): Promise<Response> {
  return api(target, "GET", `/v1/conversations/${conversationId}/messages/${messageId}`, { cookie: who.cookie });
}

export async function messageOk(target: ContractTarget, who: Person, conversationId: string, messageId: string): Promise<Message> {
  return json<Message>(await getMessage(target, who, conversationId, messageId), 200);
}

export function repliesPage(target: ContractTarget, who: Person, conversationId: string, rootId: string, query = ""): Promise<Response> {
  return api(target, "GET", `/v1/conversations/${conversationId}/messages/${rootId}/replies${query ? `?${query}` : ""}`, {
    cookie: who.cookie,
  });
}

export function pinsPage(target: ContractTarget, who: Person, conversationId: string, query = ""): Promise<Response> {
  return api(target, "GET", `/v1/conversations/${conversationId}/pins${query ? `?${query}` : ""}`, { cookie: who.cookie });
}

/** Follows `nextCursor` on route 15 or 20 and returns every item in the order received. */
export async function walkAll(page: (query: string) => Promise<Response>, limit: number): Promise<Message[][]> {
  const pages: Message[][] = [];
  let next = `limit=${limit}`;
  for (let i = 0; i < 200; i++) {
    const p = await json<Page<Message>>(await page(next), 200);
    pages.push(p.data);
    if (p.nextCursor === null) return pages;
    next = `cursor=${encodeURIComponent(p.nextCursor)}&limit=${limit}`;
  }
  throw new Error("paging did not finish");
}

/** Matches an event frame of `type`; with `messageId`, only for that message (data.messageId or data.message.id). */
export const isEvent = (type: string, conversationId: string, messageId?: string) => (f: Frame) => {
  if (f.type !== "event") return false;
  const ev = f.event as ChatEvent;
  if (ev.type !== type || ev.data.conversationId !== conversationId) return false;
  if (messageId === undefined) return true;
  const inner = ev.data.message as { id?: string } | undefined;
  return ev.data.messageId === messageId || inner?.id === messageId;
};

export async function nextEvent(socket: Socket, type: string, conversationId: string, messageId?: string): Promise<ChatEvent> {
  return (await socket.next(isEvent(type, conversationId, messageId), 5000)).event as ChatEvent;
}

/** Events of `type` this socket has seen so far for the conversation (and message, when given). */
export function seen(socket: Socket, type: string, conversationId: string, messageId?: string): ChatEvent[] {
  return socket.frames.filter(isEvent(type, conversationId, messageId)).map((f) => f.event as ChatEvent);
}

/** Every key a Message must carry, sorted, for shape checks on new routes. */
export function expectMessageShape(m: Message): void {
  expect(typeof m.rev).toBe("number");
  expect(Array.isArray(m.reactions)).toBe(true);
  for (const r of m.reactions) {
    expect(r.count).toBeGreaterThanOrEqual(r.userIds.length);
    expect(r.userIds.length).toBeLessThanOrEqual(50);
  }
  expect((m.pinnedAt === null) === (m.pinnedBy === null)).toBe(true);
}
