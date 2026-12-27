// What a comment thread of a deck looks like, for the Slides comments suites (slide-comments*). The
// requests are those of doc-comments-fixtures.ts, asked of the `slides` routes. Written before the
// build; do not edit to make the suites pass.
import {
  type Comment,
  docsPath,
  getThread,
  joinedAs,
  listThreads,
  type Listed,
  type PersonRef,
  send,
  setResolved,
  THREAD_KEYS,
} from "./doc-comments-fixtures.ts";
import { createAsset, ownedDoc } from "./crdt-fixtures.ts";
import { ERROR_CODES } from "../../apps/web/src/api/error-codes.gen.ts";
import { type ContractTarget, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { json, type Person } from "./org-fixtures.ts";

export interface SlideAnchor {
  pageId: string;
  elementId?: string | null;
}

export interface SlideThread {
  id: string;
  assetId: string;
  anchor: { pageId: string; elementId: string | null };
  quotedText: string | null;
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

/** A Doc's thread without `generation`: the ids of a deck never change. */
export const SLIDE_THREAD_KEYS = THREAD_KEYS.filter((key) => key !== "generation");

export const slidesPath = (assetId: string, rest = ""): string => docsPath(assetId, rest, "slides");

export interface SlideThreadInput {
  anchor: SlideAnchor;
  quotedText?: string;
  body: string;
  mentionUserIds?: string[];
}

export function slideThreadInput(overrides: Partial<SlideThreadInput> = {}): SlideThreadInput {
  return { anchor: { pageId: "s1", elementId: "title" }, quotedText: "Quarterly plan", body: "Please check this number", ...overrides };
}

/** A thread from exactly `input`, so a caller can leave `quotedText` or `elementId` out. */
export async function postSlideThread(target: ContractTarget, who: Person, assetId: string, input: unknown, key?: string): Promise<SlideThread> {
  const res = await send(target, who, "POST", slidesPath(assetId, "/comment-threads"), input, key);
  const thread = await json<SlideThread>(res, 201);
  expectCamelCaseKeys(thread);
  return thread;
}

export function createSlideThread(
  target: ContractTarget,
  who: Person,
  assetId: string,
  overrides: Partial<SlideThreadInput> = {},
): Promise<SlideThread> {
  return postSlideThread(target, who, assetId, slideThreadInput(overrides));
}

export async function getSlideThread(target: ContractTarget, who: Person, assetId: string, threadId: string): Promise<SlideThread> {
  return (await getThread(target, who, assetId, threadId, "slides")) as unknown as SlideThread;
}

export async function listSlideThreads(target: ContractTarget, who: Person, assetId: string, query = ""): Promise<Listed<SlideThread>> {
  return (await listThreads(target, who, assetId, query, "slides")) as unknown as Listed<SlideThread>;
}

export async function resolveSlideThread(
  target: ContractTarget,
  who: Person,
  assetId: string,
  threadId: string,
  isResolved: boolean,
): Promise<SlideThread> {
  return json<SlideThread>(await setResolved(target, who, assetId, threadId, isResolved, "slides"), 200);
}

export interface Deck {
  owner: Person;
  editor: Person;
  commenter: Person;
  viewer: Person;
  assetId: string;
}

/** One deck with its owner and one person of each grant role. */
export async function deck(target: ContractTarget): Promise<Deck> {
  const { owner, asset } = await ownedDoc(target, "slide");
  const [editor, commenter, viewer] = await Promise.all([
    joinedAs(target, owner, asset.id, "editor"),
    joinedAs(target, owner, asset.id, "commenter"),
    joinedAs(target, owner, asset.id, "viewer"),
  ]);
  return { owner, editor, commenter, viewer, assetId: asset.id };
}

/** Another deck of the same owner. */
export async function anotherDeck(target: ContractTarget, owner: Person): Promise<string> {
  return (await createAsset(target, owner, "slide", "Board review")).id;
}

export interface Call {
  name: string;
  method: string;
  path: string;
  body?: unknown;
}

/** Every route of the family at `path` that reads, and every one that writes. */
export function calls(path: (rest: string) => string, threadId: string, commentId: string, create: unknown): { reads: Call[]; writes: Call[] } {
  return {
    reads: [
      { name: "list threads", method: "GET", path: path("/comment-threads") },
      { name: "get thread", method: "GET", path: path(`/comment-threads/${threadId}`) },
      { name: "list comments", method: "GET", path: path(`/comment-threads/${threadId}/comments`) },
      { name: "get comment", method: "GET", path: path(`/comments/${commentId}`) },
      { name: "candidates", method: "GET", path: path("/mention-candidates") },
    ],
    writes: [
      { name: "create thread", method: "POST", path: path("/comment-threads"), body: create },
      { name: "reply", method: "POST", path: path(`/comment-threads/${threadId}/comments`), body: { body: "Reply" } },
      { name: "resolve", method: "PATCH", path: path(`/comment-threads/${threadId}`), body: { isResolved: true } },
      { name: "edit comment", method: "PATCH", path: path(`/comments/${commentId}`), body: { body: "Edited" } },
      { name: "delete comment", method: "DELETE", path: path(`/comments/${commentId}`) },
    ],
  };
}

export async function expectEach(t: ContractTarget, who: Person | undefined, list: Call[], code: "not_found" | "permission_denied" | "asset_trashed" | "unauthenticated"): Promise<void> {
  for (const call of list) {
    const res = await send(t, who, call.method, call.path, call.body);
    expect(`${call.name}: ${res.status}`).toBe(`${call.name}: ${ERROR_CODES[code].status}`);
    await expectErrorEnvelope(res, code);
  }
}
