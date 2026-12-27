// Fixtures for the Docs comments suites (doc-comments*.contract.test.ts). Written before the build; do
// not edit to make the suites pass. Anchor bytes come from real `yjs`: the server only ever sees what a
// Yjs client encodes.
import { expect } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import { freshIp, PASSWORD, randomToken, uniqueEmail, WEB_ORIGIN } from "./fixtures.ts";
import { type ContractTarget, expectCamelCaseKeys } from "./harness.ts";
import { createAsset, grant, type GrantRole, ownedDoc } from "./crdt-fixtures.ts";
import { api, json, type Person, person } from "./org-fixtures.ts";

export interface PersonRef {
  id: string;
  displayName: string;
}

export interface Anchor {
  start: string;
  end: string;
}

export interface Comment {
  id: string;
  threadId: string;
  author: PersonRef | null;
  body: string;
  mentions: PersonRef[];
  editedAt: string | null;
  createdAt: string;
  updatedAt: string;
  access: { canEdit: boolean; canDelete: boolean };
}

export interface Thread {
  id: string;
  assetId: string;
  anchor: Anchor;
  generation: number;
  quotedText: string;
  isResolved: boolean;
  resolvedAt: string | null;
  resolvedBy: PersonRef | null;
  rootComment: Comment;
  replyCount: number;
  lastReplyAt: string | null;
  createdAt: string;
  updatedAt: string;
  access: { canResolve: boolean; canDelete: boolean };
}

export interface Candidate {
  id: string;
  displayName: string;
  isGuest: boolean;
}

export interface Listed<T> {
  data: T[];
  nextCursor: string | null;
}

export const THREAD_KEYS = [
  "access",
  "anchor",
  "assetId",
  "createdAt",
  "generation",
  "id",
  "isResolved",
  "lastReplyAt",
  "quotedText",
  "replyCount",
  "resolvedAt",
  "resolvedBy",
  "rootComment",
  "updatedAt",
];

export const COMMENT_KEYS = ["access", "author", "body", "createdAt", "editedAt", "id", "mentions", "threadId", "updatedAt"];

// ---- Requests

/** The routes a comment call goes to: a Doc's, or a deck's. */
export type Family = "docs" | "slides";

export function docsPath(assetId: string, rest = "", family: Family = "docs"): string {
  return `/v1/${family}/${assetId}${rest}`;
}

/** One request as `who` (no session when undefined), with an Idempotency-Key when `key` is given. */
export function send(
  target: ContractTarget,
  who: Person | undefined,
  method: string,
  path: string,
  body?: unknown,
  key?: string,
): Promise<Response> {
  if (key === undefined) return api(target, method, path, { cookie: who?.cookie, body });
  const headers: Record<string, string> = { "x-forwarded-for": freshIp(), origin: WEB_ORIGIN, "idempotency-key": key };
  if (who !== undefined) headers.cookie = `achilles_session=${who.cookie}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return target.fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

// ---- Anchors

/** A document with one paragraph holding `text`, from a client with a fixed id, so the bytes are stable. */
export function textDoc(text: string, clientId = 3_000_000_000): { doc: Y.Doc; run: Y.XmlText } {
  const doc = new Y.Doc();
  doc.clientID = clientId;
  const fragment = doc.getXmlFragment("default");
  const paragraph = new Y.XmlElement("paragraph");
  fragment.insert(0, [paragraph]);
  const run = new Y.XmlText();
  paragraph.insert(0, [run]);
  run.insert(0, text);
  return { doc, run };
}

export const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

export const unbase64 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "base64"));

/** The encoded relative position at `index` of `type`, as the editor encodes it. */
export function position(type: Y.XmlText, index: number, assoc: number): Uint8Array {
  return Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(type, index, assoc));
}

/** The anchor of characters `from`..`to` of a paragraph: the start binds right, the end binds left. */
export function anchorFor(text = "The launch plan is ready", from = 4, to = 10): Anchor {
  const { run } = textDoc(text);
  return { start: base64(position(run, from, 0)), end: base64(position(run, to, -1)) };
}

// ---- Bodies and calls

export interface ThreadInput {
  anchor: Anchor;
  generation: number;
  quotedText: string;
  body: string;
  mentionUserIds?: string[];
}

export function threadInput(overrides: Partial<ThreadInput> = {}): ThreadInput {
  return { anchor: anchorFor(), generation: 1, quotedText: "launch", body: "Please check this date", ...overrides };
}

export async function createThread(
  target: ContractTarget,
  who: Person,
  assetId: string,
  overrides: Partial<ThreadInput> = {},
): Promise<Thread> {
  const res = await send(target, who, "POST", docsPath(assetId, "/comment-threads"), threadInput(overrides));
  const thread = await json<Thread>(res, 201);
  expectCamelCaseKeys(thread);
  return thread;
}

export async function reply(
  target: ContractTarget,
  who: Person,
  assetId: string,
  threadId: string,
  body = "Agreed",
  mentionUserIds?: string[],
  family?: Family,
): Promise<Comment> {
  const res = await send(target, who, "POST", docsPath(assetId, `/comment-threads/${threadId}/comments`, family), {
    body,
    ...(mentionUserIds === undefined ? {} : { mentionUserIds }),
  });
  return json<Comment>(res, 201);
}

export async function getThread(target: ContractTarget, who: Person, assetId: string, threadId: string, family?: Family): Promise<Thread> {
  return json<Thread>(await send(target, who, "GET", docsPath(assetId, `/comment-threads/${threadId}`, family)), 200);
}

export async function listThreads(target: ContractTarget, who: Person, assetId: string, query = "", family?: Family): Promise<Listed<Thread>> {
  return json<Listed<Thread>>(await send(target, who, "GET", docsPath(assetId, `/comment-threads${query}`, family)), 200);
}

export async function listComments(
  target: ContractTarget,
  who: Person,
  assetId: string,
  threadId: string,
  query = "",
  family?: Family,
): Promise<Listed<Comment>> {
  const path = docsPath(assetId, `/comment-threads/${threadId}/comments${query}`, family);
  return json<Listed<Comment>>(await send(target, who, "GET", path), 200);
}

export function setResolved(
  target: ContractTarget,
  who: Person,
  assetId: string,
  threadId: string,
  isResolved: boolean,
  family?: Family,
): Promise<Response> {
  return send(target, who, "PATCH", docsPath(assetId, `/comment-threads/${threadId}`, family), { isResolved });
}

export function getComment(target: ContractTarget, who: Person, assetId: string, commentId: string, family?: Family): Promise<Response> {
  return send(target, who, "GET", docsPath(assetId, `/comments/${commentId}`, family));
}

export function editComment(
  target: ContractTarget,
  who: Person,
  assetId: string,
  commentId: string,
  change: { body: string; mentionUserIds?: string[] },
  family?: Family,
): Promise<Response> {
  return send(target, who, "PATCH", docsPath(assetId, `/comments/${commentId}`, family), change);
}

export function deleteComment(target: ContractTarget, who: Person, assetId: string, commentId: string, family?: Family): Promise<Response> {
  return send(target, who, "DELETE", docsPath(assetId, `/comments/${commentId}`, family));
}

export function notifyMentions(
  target: ContractTarget,
  who: Person,
  assetId: string,
  userIds: string[],
  key?: string,
): Promise<Response> {
  return send(target, who, "POST", docsPath(assetId, "/mentions"), { userIds }, key);
}

export async function candidates(
  target: ContractTarget,
  who: Person,
  assetId: string,
  query = "?scope=comments",
  family?: Family,
): Promise<Listed<Candidate>> {
  return json<Listed<Candidate>>(await send(target, who, "GET", docsPath(assetId, `/mention-candidates${query}`, family)), 200);
}

/** Every candidate page in order, following nextCursor; fails when the pages do not end. */
export async function candidatePages(
  target: ContractTarget,
  who: Person,
  assetId: string,
  query = "?scope=comments",
  family?: Family,
): Promise<Listed<Candidate>[]> {
  const pages: Listed<Candidate>[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 100; i++) {
    const next: string = cursor === null ? query : `${query}&cursor=${encodeURIComponent(cursor)}`;
    const page = await candidates(target, who, assetId, next, family);
    pages.push(page);
    cursor = page.nextCursor;
    if (cursor === null) return pages;
  }
  throw new Error("candidate pages did not end");
}

export function fieldsOf(envelope: { error: { errors?: { field: string }[] } }): string[] {
  return (envelope.error.errors ?? []).map((error) => error.field);
}

// ---- People and documents

/** A signed-in person with a display name of their own: an invited member who accepts with that name. */
export async function namedPerson(
  target: ContractTarget,
  orgId: string,
  displayName: string,
  role: "member" | "guest" = "member",
): Promise<Person> {
  const email = uniqueEmail();
  const invited = await target.fixtures.createUser({ orgId, role, status: "invited" });
  const token = randomToken();
  await target.fixtures.setAuthToken(invited.userId, "invite", token);
  const res = await api(target, "POST", "/v1/auth/invites/accept", { body: { token, password: PASSWORD, displayName } });
  expect(res.status, email).toBe(200);
  const raw = res.headers.getSetCookie().find((line) => line.startsWith("achilles_session="));
  if (!raw) throw new Error("accepting the invite returned no session cookie");
  return { userId: invited.userId, orgId, email: invited.email, cookie: raw.split(";")[0].slice("achilles_session=".length) };
}

/** A member or guest with `role` on the asset who never signs in; cheap, for filling a list. */
export async function granted(
  target: ContractTarget,
  owner: Person,
  assetId: string,
  role: GrantRole,
  orgRole: "member" | "guest" = "member",
): Promise<string> {
  const user = await target.fixtures.createUser({ orgId: owner.orgId, role: orgRole });
  await grant(target, owner, assetId, { userId: user.userId, orgId: owner.orgId, email: user.email, cookie: "" }, role);
  return user.userId;
}

/** A signed-in person of `orgRole` holding `role` on the asset. */
export async function joinedAs(
  target: ContractTarget,
  owner: Person,
  assetId: string,
  role: GrantRole,
  orgRole: "member" | "guest" = "member",
): Promise<Person> {
  const who = await person(target, orgRole, owner.orgId);
  await grant(target, owner, assetId, who, role);
  return who;
}

export interface Cast {
  owner: Person;
  editor: Person;
  commenter: Person;
  viewer: Person;
  assetId: string;
}

/** One document with its owner and one person of each grant role. */
export async function cast(target: ContractTarget): Promise<Cast> {
  const { owner, asset } = await ownedDoc(target);
  const [editor, commenter, viewer] = await Promise.all([
    joinedAs(target, owner, asset.id, "editor"),
    joinedAs(target, owner, asset.id, "commenter"),
    joinedAs(target, owner, asset.id, "viewer"),
  ]);
  return { owner, editor, commenter, viewer, assetId: asset.id };
}

/** Another document of the same owner. */
export async function anotherDoc(target: ContractTarget, owner: Person): Promise<string> {
  return (await createAsset(target, owner, "doc", "Release notes")).id;
}
