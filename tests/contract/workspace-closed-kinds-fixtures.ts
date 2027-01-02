// Fixtures for the closed-kinds suite (workspace-closed-kinds.contract.test.ts): the asset and
// chat calls the refusals are asserted through, on both doors.
import type { ContractTarget, ErrorEnvelope } from "./harness.ts";
import { createChannel, key, messagesPage, type Conversation, type Message } from "./chat-fixtures.ts";
import { send } from "./doc-comments-fixtures.ts";
import { api, json, person, type Page, type Person } from "./org-fixtures.ts";
import { syncOrgTuples, type Asset, type Space } from "./workspace-fixtures.ts";

export const ASSETS = "/v1/workspace/assets";
export const SPACES = "/v1/workspace/spaces";
export const CHAT_TITLE = "Rencana peluncuran Q1";

/** The field pointers of a 400 invalid_request, such as "/kind". */
export function fieldsOf(envelope: ErrorEnvelope): string[] {
  return (envelope.error.errors ?? []).map((error) => error.field);
}

export async function createSpace(target: ContractTarget, caller: Person, body: Record<string, unknown>): Promise<Space> {
  return json<Space>(await api(target, "POST", SPACES, { cookie: caller.cookie, body }), 201);
}

export async function driveIds(target: ContractTarget, caller: Person): Promise<string[]> {
  const page = await json<Page<Asset>>(await api(target, "GET", `${ASSETS}?view=my_drive&limit=100`, { cookie: caller.cookie }), 200);
  return page.data.map((asset) => asset.id);
}

export async function spaceIds(target: ContractTarget, caller: Person, spaceId: string): Promise<string[]> {
  const page = await json<Page<Asset>>(
    await api(target, "GET", `${ASSETS}?view=space&spaceId=${spaceId}&limit=100`, { cookie: caller.cookie }),
    200,
  );
  return page.data.map((asset) => asset.id);
}

export async function trashIds(target: ContractTarget, caller: Person): Promise<string[]> {
  const page = await json<Page<Asset>>(await api(target, "GET", `${ASSETS}?view=trash&limit=100`, { cookie: caller.cookie }), 200);
  return page.data.map((asset) => asset.id);
}

/** A direct grant on one asset, as `caller`. */
export async function grant(target: ContractTarget, caller: Person, assetId: string, email: string, role: string): Promise<void> {
  await json(await api(target, "POST", `${ASSETS}/${assetId}/grants`, { cookie: caller.cookie, body: { email, role } }), 201);
}

export interface Room {
  orgId: string;
  creator: Person;
  member: Person;
  channel: Conversation;
}

/** A channel of one new org, owned by `creator`, with one other member. */
export async function launchRoom(target: ContractTarget): Promise<Room> {
  const orgId = await target.fixtures.createOrg();
  const creator = await person(target, "member", orgId);
  const member = await person(target, "member", orgId);
  await syncOrgTuples(target, orgId);
  return { orgId, creator, member, channel: await createChannel(target, creator, [member.userId]) };
}

/** POST /v1/conversations/{id}/docs as is, so a test can assert on a refusal. */
export function postChatDoc(
  target: ContractTarget,
  who: Person | undefined,
  conversationId: string,
  body: unknown = { title: CHAT_TITLE },
  idempotencyKey?: string,
): Promise<Response> {
  return send(target, who, "POST", `/v1/conversations/${conversationId}/docs`, body, idempotencyKey);
}

export { key };

/** The document cards of a chat, as its members read them. */
export async function docCards(target: ContractTarget, who: Person, conversationId: string): Promise<Message[]> {
  const page = await json<{ data: Message[] }>(await messagesPage(target, who, conversationId, "?limit=200"), 200);
  return page.data.filter((message) => message.card?.cardType === "docs.document");
}
