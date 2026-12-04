// Helpers for the W2-1 PR3b suites: external groups, `system` messages and cards (docs/chat.md
// "W2-1 additions (PR3b)"). Every call goes through the real session cookie and Origin guard.
import { expect } from "bun:test";

import { freshIp, WEB_ORIGIN } from "./fixtures.ts";
import type { ContractTarget } from "./harness.ts";
import { api, json, type Person } from "./org-fixtures.ts";
import { type CardAction, type CardView, fields, key, type Member, type Message, type Page } from "./chat-fixtures.ts";

/** One row of GET /v1/contacts/external, as far as these helpers read it. */
interface ContactRow {
  id: string;
  direction: "incoming" | "outgoing";
  email: string;
}

/** Makes `a` and `b` accepted external contacts: `a` requests by email, `b` accepts. */
export async function connectContacts(target: ContractTarget, a: Person, b: Person): Promise<void> {
  const requested = await api(target, "POST", "/v1/contacts/external", { cookie: a.cookie, body: { email: b.email } });
  expect(requested.status).toBe(202);
  const incoming = await json<Page<ContactRow>>(
    await api(target, "GET", "/v1/contacts/external?limit=200", { cookie: b.cookie }),
    200,
  );
  const row = incoming.data.find((r) => r.direction === "incoming" && r.email.toLowerCase() === a.email.toLowerCase());
  if (!row) throw new Error("no incoming contact request from that person");
  expect((await api(target, "POST", `/v1/contacts/external/${row.id}/accept`, { cookie: b.cookie })).status).toBe(200);
}

/** The caller's own contact row id for an accepted or pending contact of `peer` (for revoke). */
export async function contactRowIdFor(target: ContractTarget, who: Person, peer: Person): Promise<string> {
  const page = await json<Page<{ id: string; contact: { userId: string } | null }>>(
    await api(target, "GET", "/v1/contacts/external?limit=200", { cookie: who.cookie }),
    200,
  );
  const row = page.data.find((r) => r.contact?.userId === peer.userId);
  if (!row) throw new Error("no contact row for that peer");
  return row.id;
}

/** Removes the contact pair from the caller's side (route: DELETE /v1/contacts/external/{id}). */
export function revokeContact(target: ContractTarget, who: Person, rowId: string): Promise<Response> {
  return api(target, "DELETE", `/v1/contacts/external/${rowId}`, { cookie: who.cookie });
}

/** POST /v1/conversations with any body (route 2), so tests can send bad values. */
export function createConversation(target: ContractTarget, who: Person, body: unknown): Promise<Response> {
  return api(target, "POST", "/v1/conversations", { cookie: who.cookie, body });
}

/** Creates an external group (route 2 with `isExternal: true`) and returns the response. */
export function createExternalGroup(target: ContractTarget, who: Person, memberIds: string[], name = `ext ${Bun.randomUUIDv7().slice(-8)}`): Promise<Response> {
  return createConversation(target, who, { kind: "channel", name, isExternal: true, memberIds });
}

/** POST /v1/conversations/{id}/members (route 7) with any body. */
export function addMembers(target: ContractTarget, who: Person, conversationId: string, body: unknown): Promise<Response> {
  return api(target, "POST", `/v1/conversations/${conversationId}/members`, { cookie: who.cookie, body });
}

/** DELETE /v1/conversations/{id}/members/{userId} (route 25). `userIdPath` is sent as given. */
export function removeMember(target: ContractTarget, who: Person, conversationId: string, userIdPath: string): Promise<Response> {
  return api(target, "DELETE", `/v1/conversations/${conversationId}/members/${userIdPath}`, { cookie: who.cookie });
}

/** POST /v1/conversations/{id}/leave (route 12). */
export function leaveConversation(target: ContractTarget, who: Person, conversationId: string): Promise<Response> {
  return api(target, "POST", `/v1/conversations/${conversationId}/leave`, { cookie: who.cookie });
}

/** Every member of a conversation, first page only (limit 200). */
export async function membersOf(target: ContractTarget, who: Person, conversationId: string): Promise<Member[]> {
  const page = await json<Page<Member>>(
    await api(target, "GET", `/v1/conversations/${conversationId}/members?limit=200`, { cookie: who.cookie }),
    200,
  );
  return page.data;
}

/** Display name of `userId` among the members of `conversationId`, read from the API. */
export async function displayNameOf(target: ContractTarget, who: Person, conversationId: string, userId: string): Promise<string> {
  const member = (await membersOf(target, who, conversationId)).find((m) => m.userId === userId);
  if (!member) throw new Error("no member with that id");
  return member.displayName;
}

/** POST /v1/conversations/{id}/cards (route 26) with an Idempotency-Key (fresh unless given). */
export function postCard(
  target: ContractTarget,
  who: Person,
  conversationId: string,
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
  return target.fetch(`/v1/conversations/${conversationId}/cards`, { method: "POST", headers, body: JSON.stringify(body) });
}

/** Creates a `chat.poll` card and expects 201 Message. */
export async function pollOk(target: ContractTarget, who: Person, conversationId: string, question: string, options: string[]): Promise<Message> {
  return json<Message>(await postCard(target, who, conversationId, pollBody(question, options)), 201);
}

/** The body of route 26 for a `chat.poll` card. */
export function pollBody(question: string, options: unknown): { cardType: string; input: { question: string; options: unknown } } {
  return { cardType: "chat.poll", input: { question, options } };
}

/** POST /v1/conversations/{id}/messages/{messageId}/card-actions (route 27) with any body. */
export function cardAction(target: ContractTarget, who: Person, conversationId: string, messageId: string, body: unknown): Promise<Response> {
  return api(target, "POST", `/v1/conversations/${conversationId}/messages/${messageId}/card-actions`, { cookie: who.cookie, body });
}

/** Votes for the option whose label is `option`. Returns the raw response. */
export function vote(target: ContractTarget, who: Person, conversationId: string, message: Message, option: string): Promise<Response> {
  const action = voteAction(message, option);
  return cardAction(target, who, conversationId, message.id, { actionId: "vote", value: { optionId: action.value?.optionId } });
}

/** Closes a poll (route 27, action `close`). */
export function closePoll(target: ContractTarget, who: Person, conversationId: string, messageId: string): Promise<Response> {
  return cardAction(target, who, conversationId, messageId, { actionId: "close" });
}

/** The card view of a card message; fails the test when the message is not a card. */
export function cardOf(message: Message): CardView {
  expect(message.kind).toBe("card");
  if (message.card === null) throw new Error("card message without a card view");
  return message.card;
}

/** The vote action whose label is `option` in the card view of `message`. */
export function voteAction(message: Message, option: string): CardAction {
  const action = cardOf(message).actions.find((a) => a.id === "vote" && a.label === option);
  if (!action) throw new Error(`no vote action labelled ${option}`);
  return action;
}

/** The vote count shown for `option` (the value of its field). */
export function voteCount(message: Message, option: string): string | undefined {
  return cardOf(message).fields.find((f) => f.label === option)?.value;
}

/** Asserts that a 400 answer names exactly the fields in `expected` (a set, not an order). */
export async function expectFieldSet(res: Response, expected: string[]): Promise<void> {
  expect(res.status).toBe(400);
  expect(new Set(await fields(res))).toEqual(new Set(expected));
}

/** The system messages of a conversation, oldest first, read as `who`. */
export async function systemMessages(target: ContractTarget, who: Person, conversationId: string): Promise<Message[]> {
  const page = await json<Page<Message>>(
    await api(target, "GET", `/v1/conversations/${conversationId}/messages?limit=200`, { cookie: who.cookie }),
    200,
  );
  return page.data.filter((m) => m.kind === "system");
}
