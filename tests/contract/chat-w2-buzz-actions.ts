// Helpers for the W2-1 PR3a suites: mentions and Urgent/Buzz with receipts (docs/chat.md
// "W2-1 additions (PR3a)"). Every call goes through the real session cookie and Origin guard.
import { freshIp, WEB_ORIGIN } from "./fixtures.ts";
import type { ContractTarget } from "./harness.ts";
import { api, json, type Person } from "./org-fixtures.ts";
import { type Buzz, key, type Page, type PendingBuzz, send } from "./chat-fixtures.ts";

/** POST /v1/conversations/{id}/messages with arbitrary mention/thread payload (for valid and invalid cases). */
export function sendWithMentions(
  target: ContractTarget,
  who: Person,
  conversationId: string,
  body: unknown,
  idempotencyKey: string | null = key(),
): Promise<Response> {
  return send(target, who, conversationId, body, idempotencyKey);
}

/** POST /v1/conversations/{id}/messages/{messageId}/buzzes with an Idempotency-Key (fresh unless given). */
export function buzz(
  target: ContractTarget,
  who: Person,
  conversationId: string,
  messageId: string,
  body: unknown,
  idempotencyKey: string | null = key(),
): Promise<Response> {
  const headers: Record<string, string> = {
    "x-forwarded-for": freshIp(),
    origin: WEB_ORIGIN,
    cookie: `achilles_session=${who.cookie}`,
    "content-type": "application/json",
  };
  if (idempotencyKey !== null) headers["idempotency-key"] = idempotencyKey;
  return target.fetch(`/v1/conversations/${conversationId}/messages/${messageId}/buzzes`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

/** Sends a buzz and expects 201 Buzz. */
export async function buzzOk(
  target: ContractTarget,
  who: Person,
  conversationId: string,
  messageId: string,
  body: unknown,
  idempotencyKey: string = key(),
): Promise<Buzz> {
  return json<Buzz>(await buzz(target, who, conversationId, messageId, body, idempotencyKey), 201);
}

/** GET /v1/conversations/{id}/messages/{messageId}/buzzes. */
export function listBuzzes(
  target: ContractTarget,
  who: Person,
  conversationId: string,
  messageId: string,
): Promise<Response> {
  return api(target, "GET", `/v1/conversations/${conversationId}/messages/${messageId}/buzzes`, {
    cookie: who.cookie,
  });
}

/** PUT /v1/conversations/{id}/messages/{messageId}/buzzes/ack. */
export function ackBuzz(
  target: ContractTarget,
  who: Person,
  conversationId: string,
  messageId: string,
): Promise<Response> {
  return api(target, "PUT", `/v1/conversations/${conversationId}/messages/${messageId}/buzzes/ack`, {
    cookie: who.cookie,
  });
}

/** GET /v1/buzzes with optional query string (without leading `?`). */
export function pendingBuzzes(
  target: ContractTarget,
  who: Person,
  query = "",
): Promise<Response> {
  return api(target, "GET", `/v1/buzzes${query ? `?${query}` : ""}`, { cookie: who.cookie });
}

/** Follows `nextCursor` on GET /v1/buzzes and returns every page in the order received. */
export async function walkPendingBuzzes(
  target: ContractTarget,
  who: Person,
  limit: number,
): Promise<PendingBuzz[][]> {
  const pages: PendingBuzz[][] = [];
  let next = `limit=${limit}`;
  for (let i = 0; i < 200; i++) {
    const page = await json<Page<PendingBuzz>>(await pendingBuzzes(target, who, next), 200);
    pages.push(page.data);
    if (page.nextCursor === null) return pages;
    next = `cursor=${encodeURIComponent(page.nextCursor)}&limit=${limit}`;
  }
  throw new Error("/v1/buzzes did not finish paging");
}
