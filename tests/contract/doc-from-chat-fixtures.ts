// Fixtures for the suites of a Doc created from a chat (doc-from-chat*.contract.test.ts). Written before
// the build; do not edit to make the suites pass.
import { expect } from "bun:test";

import { createChannel, type Conversation, type Message, messagesPage } from "./chat-fixtures.ts";
import { send } from "./doc-comments-fixtures.ts";
import { type ContractTarget, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { api, json, type Person, person } from "./org-fixtures.ts";
import type { Asset } from "./workspace-fixtures.ts";

export const TITLE = "Rencana peluncuran Q1";
export const ASSETS = "/v1/workspace/assets";

export interface DocFromChat {
  asset: Asset;
  membersWithAccess: number;
  membersWithoutAccess: number;
}

export interface Grant {
  id: string;
  subject: { type: string; id: string; displayName: string | null; email: string | null };
  role: string;
}

export interface Room {
  orgId: string;
  creator: Person;
  member: Person;
  channel: Conversation;
}

/** A channel of one new org, owned by `creator`, with one other member. */
export async function launchRoom(target: ContractTarget, name = "Tim peluncuran"): Promise<Room> {
  const orgId = await target.fixtures.createOrg();
  const creator = await person(target, "member", orgId);
  const member = await person(target, "member", orgId);
  return { orgId, creator, member, channel: await createChannel(target, creator, [member.userId], name) };
}

export function postDoc(
  target: ContractTarget,
  who: Person | undefined,
  conversationId: string,
  body: unknown = { title: TITLE },
  key?: string,
): Promise<Response> {
  return send(target, who, "POST", `/v1/conversations/${conversationId}/docs`, body, key);
}

export async function createDoc(
  target: ContractTarget,
  who: Person,
  conversationId: string,
  title = TITLE,
  key?: string,
): Promise<DocFromChat> {
  const made = await json<DocFromChat>(await postDoc(target, who, conversationId, { title }, key), 201);
  expect(Object.keys(made).sort()).toEqual(["asset", "membersWithAccess", "membersWithoutAccess"]);
  expectCamelCaseKeys(made);
  return made;
}

export const getAsset = (target: ContractTarget, who: Person, assetId: string): Promise<Response> =>
  api(target, "GET", `${ASSETS}/${assetId}`, { cookie: who.cookie });

export async function roleOf(target: ContractTarget, who: Person, assetId: string): Promise<string> {
  return (await json<Asset>(await getAsset(target, who, assetId), 200)).access.role;
}

export async function expectNoAccess(target: ContractTarget, who: Person, assetId: string): Promise<void> {
  await expectErrorEnvelope(await getAsset(target, who, assetId), "not_found");
}

export async function docCards(target: ContractTarget, who: Person, conversationId: string): Promise<Message[]> {
  const page = await json<{ data: Message[] }>(await messagesPage(target, who, conversationId, "?limit=200"), 200);
  return page.data.filter((message) => message.card?.cardType === "docs.document");
}

export async function grantsOf(target: ContractTarget, who: Person, assetId: string): Promise<Grant[]> {
  const res = await api(target, "GET", `${ASSETS}/${assetId}/grants`, { cookie: who.cookie });
  return (await json<{ data: Grant[] }>(res, 200)).data;
}
