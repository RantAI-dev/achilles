// Helpers for the W2-17 suites: quote reply (docs/chat.md "W2-17 additions"). Every call goes
// through the real session cookie and Origin guard.
import { expect } from "bun:test";

import type { ContractTarget } from "./harness.ts";
import { json, type Person } from "./org-fixtures.ts";
import { key, type Message, type QuotedMessage, send } from "./chat-fixtures.ts";

/** The keys of a QuotedMessage, sorted. */
export const QUOTED_MESSAGE_KEYS = [
  "attachmentCount",
  "attachmentKind",
  "createdAt",
  "isAvailable",
  "kind",
  "messageId",
  "senderDisplayName",
  "senderId",
  "seq",
  "snippet",
  "threadRootId",
];

/** The summary a reader gets when the quoted message is hidden from them. */
export const UNAVAILABLE_QUOTE: QuotedMessage = {
  messageId: null,
  isAvailable: false,
  senderId: null,
  senderDisplayName: null,
  kind: null,
  snippet: null,
  attachmentKind: null,
  attachmentCount: null,
  seq: null,
  threadRootId: null,
  createdAt: null,
};

/** POST a quote reply of `replyToMessageId` (any JSON value, so tests can send bad ids). */
export function quote(
  target: ContractTarget,
  who: Person,
  conversationId: string,
  replyToMessageId: unknown,
  body: string,
  extra: Record<string, unknown> = {},
  idempotencyKey: string = key(),
): Promise<Response> {
  return send(target, who, conversationId, { body, replyToMessageId, ...extra }, idempotencyKey);
}

/** Posts a quote reply and returns it. */
export async function quoteOk(
  target: ContractTarget,
  who: Person,
  conversationId: string,
  replyToMessageId: string,
  body: string,
  extra: Record<string, unknown> = {},
): Promise<Message> {
  return json<Message>(await quote(target, who, conversationId, replyToMessageId, body, extra), 201);
}

/** Asserts the full summary of an available quote of `quoted`, as `senderDisplayName` sees it. */
export function expectAvailableQuote(m: Message, quoted: Message, senderDisplayName: string, snippet: string | null): void {
  expect(m.quotedMessage).not.toBeNull();
  const q = m.quotedMessage as QuotedMessage;
  expect(Object.keys(q).sort()).toEqual(QUOTED_MESSAGE_KEYS);
  expect(q).toEqual({
    messageId: quoted.id,
    isAvailable: true,
    senderId: quoted.senderId,
    senderDisplayName,
    kind: quoted.kind,
    snippet,
    attachmentKind: q.attachmentKind,
    attachmentCount: quoted.attachments.length,
    seq: quoted.seq,
    threadRootId: quoted.threadRootId,
    createdAt: quoted.createdAt,
  });
}

/** The 400 body's field errors without the request id, to compare refusals with each other. */
export async function quoteRefusal(res: Response): Promise<unknown> {
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error: { code: string; errors?: unknown[] } };
  expect(body.error.code).toBe("invalid_request");
  expect(body.error.errors).toHaveLength(1);
  return body.error.errors;
}
