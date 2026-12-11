// Helpers for the W1-7 chat suites. People come from org-fixtures.ts (created in the test database,
// signed in over HTTP); every chat call below goes through the real session cookie and Origin guard.
import { expect } from "bun:test";

import { exec, freshIp, WEB_ORIGIN } from "./fixtures.ts";
import { type ContractTarget, expectErrorEnvelope } from "./harness.ts";
import { api, json, person, type Person } from "./org-fixtures.ts";
import type { Socket } from "./ws-fixtures.ts";

export const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export interface Peer {
  userId: string;
  displayName: string;
}

export interface Conversation {
  id: string;
  kind: "channel" | "dm" | "ext_dm";
  name: string | null;
  description: string;
  peer: Peer | null;
  hasExternalGuests: boolean;
  /** W2-1 PR3b: true for an `ext_dm` and for an external group. Fixed at creation. */
  isExternal: boolean;
  /** W2-1 PR3b: the creator's user id. */
  createdBy: string;
  memberCount: number;
  lastSeq: number;
  lastReadSeq: number;
  unreadCount: number;
  lastMessageAt: string | null;
  lastMessage: MessagePreview | null;
  /** W3-7: the live call on this conversation as the reader sees it, or null. */
  activeCall: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  /** W2-10: set while the group is archived; `archivedBy` is null when the system archived it. */
  archivedAt: string | null;
  archivedBy: string | null;
  /** W2-13: the channel setting; always `true` for dm and ext_dm. */
  historyVisibleToNewMembers: boolean;
  /** W2-13: the caller's cut. Messages whose thread is at or below it are hidden; `null` when none. */
  hiddenThroughSeq: number | null;
}

export type MessageKind = "text" | "system" | "card";

/** W2-1: the latest message cut for a list row; `body` is its first 200 characters. */
export interface MessagePreview {
  id: string;
  seq: number;
  senderId: string;
  senderDisplayName: string;
  body: string;
  attachmentCount: number;
  /** W2-2/W2-14: the list's text for an attachment-only message, e.g. "Sent a file: plan.pdf"; else null. */
  attachmentPreview: string | null;
  createdAt: string;
  /** W2-1 PR2: set when the latest message is a thread reply. */
  threadRootId: string | null;
  /** W2-1 PR3a: message kind (`"text"`, `"system"`, or `"card"`). */
  kind: MessageKind;
  /** W3-22: the `system` payload when the latest message is a system message; `null` otherwise. */
  system: SystemInfo | null;
}

export const CONVERSATION_KEYS = [
  "activeCall",
  "archivedAt",
  "archivedBy",
  "createdAt",
  "createdBy",
  "description",
  "hasExternalGuests",
  "hiddenThroughSeq",
  "historyVisibleToNewMembers",
  "id",
  "isExternal",
  "kind",
  "lastMessage",
  "lastMessageAt",
  "lastReadSeq",
  "lastSeq",
  "memberCount",
  "name",
  "peer",
  "unreadCount",
  "updatedAt",
];

export interface Attachment {
  blobId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
}

/** W2-1 PR2: one emoji on a message; `userIds` holds at most the first 50 reactors. */
export interface Reaction {
  emoji: string;
  count: number;
  userIds: string[];
}

export interface Message {
  id: string;
  conversationId: string;
  seq: number;
  senderId: string;
  kind: MessageKind;
  body: string;
  attachments: Attachment[];
  createdAt: string;
  threadRootId: string | null;
  replyCount: number;
  lastReplyAt: string | null;
  reactions: Reaction[];
  pinnedAt: string | null;
  pinnedBy: string | null;
  /** W2-12: user group ids this message mentioned, in request order. */
  mentionGroupIds: string[];
  mentionUserIds: string[];
  hasMentionAll: boolean;
  buzzedAt: string | null;
  rev: number;
  /** W2-1 PR3b: set only when `kind` is `card`, the same for every viewer. */
  card: CardView | null;
  /** W2-1 PR3b: set only when `kind` is `system`. */
  system: SystemInfo | null;
  /** W2-17: the quoted message as this reader sees it; `null` when the message quotes nothing. */
  quotedMessage: QuotedMessage | null;
}

/** W2-17: a quote summary. When `isAvailable` is false every other field is `null`. */
export interface QuotedMessage {
  messageId: string | null;
  isAvailable: boolean;
  senderId: string | null;
  senderDisplayName: string | null;
  kind: "text" | "card" | null;
  snippet: string | null;
  attachmentKind: "image" | "file" | null;
  attachmentCount: number | null;
  seq: number | null;
  threadRootId: string | null;
  createdAt: string | null;
}

export type CardActionStyle = "primary" | "default" | "danger";

export interface CardField {
  label: string;
  value: string;
}

/** W2-1 PR3b: one button of a card. `allowedUserIds` is a UI hint; the handler decides who may act. */
export interface CardAction {
  id: string;
  label: string;
  style: CardActionStyle;
  value: Record<string, unknown> | null;
  isDisabled: boolean;
  allowedUserIds: string[] | null;
  selectedUserIds: string[];
}

/** W2-1 PR3b: the view a card message carries (docs/chat.md "Shapes"). */
export interface CardView {
  cardType: string;
  title: string;
  text: string | null;
  status: string | null;
  fields: CardField[];
  actions: CardAction[];
}

export type SystemMessageType = "members_added" | "member_removed" | "member_left" | "call_ended" | "call_missed" | "call_declined";

/** W2-1 PR3b: the `system` payload of a system message. */
export interface SystemInfo {
  type: SystemMessageType;
  actorId: string;
  userIds: string[];
  /** W3-7: on `call_ended` and `call_missed` only. */
  mediaKind?: "audio" | "video";
  /** W3-7: on an answered `call_ended` only. */
  durationSeconds?: number;
}

export const MESSAGE_KEYS = [
  "attachments",
  "body",
  "buzzedAt",
  "card",
  "conversationId",
  "createdAt",
  "hasMentionAll",
  "id",
  "kind",
  "lastReplyAt",
  "mentionGroupIds",
  "mentionUserIds",
  "pinnedAt",
  "pinnedBy",
  "quotedMessage",
  "reactions",
  "replyCount",
  "rev",
  "senderId",
  "seq",
  "system",
  "threadRootId",
];

/** W2-1 PR3a: one recipient row of a Buzz. */
export interface BuzzRecipient {
  userId: string;
  isRead: boolean;
  acknowledgedAt: string | null;
}

/** W2-1 PR3a: one Urgent/Buzz record with its recipient receipts. */
export interface Buzz {
  id: string;
  conversationId: string;
  messageId: string;
  senderId: string;
  isAll: boolean;
  createdAt: string;
  recipients: BuzzRecipient[];
}

/** W2-1 PR3a: an unacknowledged buzz for the caller (GET /v1/buzzes). */
export interface PendingBuzz {
  buzzId: string;
  conversationId: string;
  messageId: string;
  senderId: string;
  preview: string | null;
  createdAt: string;
}

/** W2-1 PR3a: acknowledgement response (PUT .../buzzes/ack). */
export interface BuzzAck {
  messageId: string;
  acknowledgedAt: string;
}

export interface Member {
  userId: string;
  displayName: string;
  isGuest: boolean;
  isExternal: boolean;
  isActive: boolean;
  lastReadSeq: number;
  role: "owner" | "admin" | "member";
}

export interface Page<T> {
  data: T[];
  nextCursor: string | null;
}

/** A fresh Idempotency-Key. */
export function key(): string {
  return `k-${Bun.randomUUIDv7()}`;
}

/** POST /v1/conversations/{id}/messages with an Idempotency-Key (a fresh one unless given). */
export function send(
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
  return target.fetch(`/v1/conversations/${conversationId}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

/** Sends `text` and returns the created message. */
export async function say(target: ContractTarget, who: Person, conversationId: string, text: string): Promise<Message> {
  return json<Message>(await send(target, who, conversationId, { body: text }), 201);
}

export async function createChannel(
  target: ContractTarget,
  who: Person,
  memberIds: string[],
  name = `room ${Bun.randomUUIDv7().slice(-8)}`,
): Promise<Conversation> {
  const res = await api(target, "POST", "/v1/conversations", { cookie: who.cookie, body: { kind: "channel", name, memberIds } });
  return json<Conversation>(res, 201);
}

export function openDm(target: ContractTarget, who: Person, kind: "dm" | "ext_dm", userId: string): Promise<Response> {
  return api(target, "POST", "/v1/conversations", { cookie: who.cookie, body: { kind, userId } });
}

export async function getConversation(target: ContractTarget, who: Person, id: string): Promise<Conversation> {
  return json<Conversation>(await api(target, "GET", `/v1/conversations/${id}`, { cookie: who.cookie }), 200);
}

/** Every conversation the caller can list, following nextCursor. */
export async function listAll(target: ContractTarget, who: Person, limit = 200): Promise<Conversation[]> {
  const out: Conversation[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 100; i++) {
    const query = `limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const page = await json<Page<Conversation>>(await api(target, "GET", `/v1/conversations?${query}`, { cookie: who.cookie }), 200);
    out.push(...page.data);
    if (page.nextCursor === null) return out;
    cursor = page.nextCursor;
  }
  throw new Error("/v1/conversations did not finish paging");
}

export function messagesPage(target: ContractTarget, who: Person, id: string, query = ""): Promise<Response> {
  return api(target, "GET", `/v1/conversations/${id}/messages${query ? `?${query}` : ""}`, { cookie: who.cookie });
}

/** Follows nextCursor from `query` until the end and returns every message in the order received. */
export async function walk(target: ContractTarget, who: Person, id: string, query: string, limit: number): Promise<Message[][]> {
  const pages: Message[][] = [];
  let next = `${query}${query ? "&" : ""}limit=${limit}`;
  for (let i = 0; i < 200; i++) {
    const page = await json<Page<Message>>(await messagesPage(target, who, id, next), 200);
    pages.push(page.data);
    if (page.nextCursor === null) return pages;
    next = `cursor=${encodeURIComponent(page.nextCursor)}&limit=${limit}`;
  }
  throw new Error("messages did not finish paging");
}

export function markRead(target: ContractTarget, who: Person, id: string, lastReadSeq: unknown): Promise<Response> {
  return api(target, "PUT", `/v1/conversations/${id}/read`, { cookie: who.cookie, body: { lastReadSeq } });
}

/** Two members of two different orgs with an accepted external contact between them. */
export async function externalPair(target: ContractTarget): Promise<[Person, Person]> {
  const a = await person(target, "member", await target.fixtures.createOrg());
  const b = await person(target, "member", await target.fixtures.createOrg());
  const requested = await api(target, "POST", "/v1/contacts/external", { cookie: a.cookie, body: { email: b.email } });
  expect(requested.status).toBe(202);
  const incoming = await json<Page<{ id: string; direction: string }>>(
    await api(target, "GET", "/v1/contacts/external?limit=200", { cookie: b.cookie }),
    200,
  );
  const row = incoming.data.find((r) => r.direction === "incoming");
  if (!row) throw new Error("no incoming contact request");
  const accepted = await api(target, "POST", `/v1/contacts/external/${row.id}/accept`, { cookie: b.cookie });
  expect(accepted.status).toBe(200);
  return [a, b];
}

/** Writes one tuple straight into permission_tuples, for setups the API cannot make. */
export async function tuple(
  orgId: string,
  objectId: string,
  subjectType: string,
  subjectId: string,
  subjectRelation: string | null = null,
): Promise<void> {
  await exec(
    "INSERT INTO permission_tuples (id, org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation) VALUES ($1, $2, 'conversation', $3, 'member', $4, $5, $6)",
    Bun.randomUUIDv7(),
    orgId,
    objectId,
    subjectType,
    subjectId,
    subjectRelation,
  );
}

/** The `errors[].field` values of a 400 invalid_request answer. */
export async function fields(res: Response): Promise<string[]> {
  const body = await expectErrorEnvelope(res, "invalid_request");
  return body.error.errors?.map((e) => e.field) ?? [];
}

export interface ReadyBlob {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  bytes: Uint8Array;
}

/** A blob uploaded by `who` and completed, so it is `ready` in `who`'s org (W1-5 flow). */
export async function readyBlob(
  target: ContractTarget,
  who: Person,
  filename = "notes.txt",
  contentType = "text/plain",
): Promise<ReadyBlob> {
  const bytes = new TextEncoder().encode(`chat ${crypto.randomUUID()}`);
  const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const created = await json<{ blob: { id: string }; upload: { url: string; headers: { name: string; value: string }[] } }>(
    await api(target, "POST", "/v1/blobs", {
      cookie: who.cookie,
      body: { filename, contentType, sizeBytes: bytes.length, sha256 },
    }),
    201,
  );
  const headers: Record<string, string> = {};
  for (const h of created.upload.headers) headers[h.name] = h.value;
  expect((await target.external(created.upload.url, { method: "PUT", headers, body: bytes })).status).toBe(200);
  await json(await api(target, "POST", `/v1/blobs/${created.blob.id}/complete`, { cookie: who.cookie }), 200);
  return { id: created.blob.id, filename, contentType, sizeBytes: bytes.length, bytes };
}

/** A blob created by `who` but never uploaded, so it stays `pending`. */
export async function pendingBlob(target: ContractTarget, who: Person): Promise<string> {
  const created = await json<{ blob: { id: string } }>(
    await api(target, "POST", "/v1/blobs", {
      cookie: who.cookie,
      body: { filename: "later.txt", contentType: "text/plain", sizeBytes: 3, sha256: "a".repeat(64) },
    }),
    201,
  );
  return created.blob.id;
}

/** The caller's own external contact row id for `peer` (for block and remove). */
export async function contactRowId(target: ContractTarget, who: Person, peer: Person): Promise<string> {
  const page = await json<Page<{ id: string; contact: { userId: string } | null }>>(
    await api(target, "GET", "/v1/contacts/external?limit=200", { cookie: who.cookie }),
    200,
  );
  const row = page.data.find((r) => r.contact?.userId === peer.userId);
  if (!row) throw new Error("no contact row for that peer");
  return row.id;
}

/**
 * Waits until every outbox row of an aggregate is published. The dispatcher fans a row out before it
 * marks it published, so when this returns the frames for those rows are on their way to the sockets.
 * A poll on the database with a deadline, not a fixed wait: under load the dispatcher can lag.
 * The deadline must stay below the timeout of the calling file (setDefaultTimeout, 60 s in every file
 * that calls this), so the helper's own error is what fails when a row never publishes.
 */
export async function outboxSettled(aggregateId: string, deadlineMs = 10_000): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const [row] = await rows<{ open: number }>(
      "SELECT count(*)::int AS open FROM outbox_events WHERE aggregate_id = $1 AND status <> 'published'",
      aggregateId,
    );
    if (row.open === 0) return;
    if (Date.now() > deadline) throw new Error(`outbox rows of ${aggregateId} are still unpublished after ${deadlineMs} ms`);
    await Bun.sleep(20);
  }
}

/**
 * Delivers a sentinel to `socket` and waits for its frame: `who` posts in a fresh channel only
 * they belong to, so the frame proves the outbox dispatcher has fanned out every earlier row to
 * this socket (it claims rows in id order, and the sentinel's row is the newest). Use it before
 * asserting that an earlier frame never reached `who`'s socket; a fixed sleep proves no such
 * thing. It bounds frames from the same dispatcher path (chat and call events); notification
 * frames come from the notify consumer, so those need a notification sentinel instead.
 */
export async function deliverSentinel(target: ContractTarget, who: Person, socket: Socket): Promise<Message> {
  const room = await createChannel(target, who, []);
  const msg = await say(target, who, room.id, "sentinel");
  await socket.next(
    (f) =>
      f.type === "event" &&
      (f.event as { type: string; data: { conversationId?: string; message?: { id?: string } } }).type ===
        "message.created" &&
      (f.event as { data: { conversationId?: string } }).data.conversationId === room.id &&
      (f.event as { data: { message?: { id?: string } } }).data.message?.id === msg.id,
    5000,
  );
  return msg;
}

/** Rows read straight from the test database. */
export async function rows<T>(query: string, ...params: unknown[]): Promise<T[]> {
  const { SQL } = await import("bun");
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is unset");
  const db = new SQL(url);
  try {
    return (await db.unsafe(query, params)) as T[];
  } finally {
    await db.close();
  }
}
