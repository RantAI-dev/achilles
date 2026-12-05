// Helpers for the W2-13 suites: the group setting "new members can see chat history"
// (PATCH /v1/conversations/{id}/settings) and the rooms it cuts (docs/chat.md W2-13). Every call
// goes through the real session cookie and Origin guard.
import { freshIp, WEB_ORIGIN } from "./fixtures.ts";
import type { ContractTarget } from "./harness.ts";
import { api, auditActions, json, orgWithRoles, person, type Person, type Role } from "./org-fixtures.ts";
import { type Conversation, createChannel, type Message, say } from "./chat-fixtures.ts";
import { pin } from "./chat-w2-actions.ts";
import { pollOk } from "./chat-w2-pr3b-actions.ts";

/** PATCH /v1/conversations/{id}/settings with any JSON body. */
export function setHistory(target: ContractTarget, who: Person, conversationId: string, body: unknown): Promise<Response> {
  return api(target, "PATCH", `/v1/conversations/${conversationId}/settings`, { cookie: who.cookie, body });
}

/** The settings route with a raw JSON text body, so a duplicate key or a non-object can be sent. */
export function setHistoryRaw(target: ContractTarget, who: Person, conversationId: string, text: string): Promise<Response> {
  return target.fetch(`/v1/conversations/${conversationId}/settings`, {
    method: "PATCH",
    headers: {
      "x-forwarded-for": freshIp(),
      origin: WEB_ORIGIN,
      cookie: `achilles_session=${who.cookie}`,
      "content-type": "application/json",
    },
    body: text,
  });
}

/** PATCHes the setting to `value` and expects 200 with the caller's Conversation. */
export async function setHistoryOk(target: ContractTarget, who: Person, conversationId: string, value: boolean): Promise<Conversation> {
  return json<Conversation>(await setHistory(target, who, conversationId, { historyVisibleToNewMembers: value }), 200);
}

/** POST /v1/conversations/{id}/members expecting 200 Conversation. */
export async function addMembersOk(target: ContractTarget, who: Person, conversationId: string, userIds: string[]): Promise<Conversation> {
  return json<Conversation>(
    await api(target, "POST", `/v1/conversations/${conversationId}/members`, { cookie: who.cookie, body: { userIds } }),
    200,
  );
}

export interface CutRoom {
  org: Record<Role, Person> & { orgId: string };
  /** The channel's owner (a plain org member, as a group owner needs no org role). */
  owner: Person;
  /** On the roster when the setting was turned off, so this member keeps the full history. */
  member: Person;
  /** Added while the setting was off, so this member holds the cut. */
  joiner: Person;
  room: Conversation;
  /** The messages before the cut, hidden from `joiner`. */
  old: Message[];
  /** The `chat.poll` card written before the flip, when `oldPoll` was asked for. */
  poll: Message | null;
  /** `joiner`'s cut: the conversation counter at the join. */
  cut: number;
}

/**
 * A channel whose setting was turned off after `oldCount` messages. With `pinOld`, the owner has
 * pinned the first old message; with `oldPoll`, the owner has written a poll card, also old. The
 * flip itself is audited once, so a suite that counts audits builds its room by hand instead.
 */
export async function cutRoom(target: ContractTarget, opts: { oldCount?: number; pinOld?: boolean; oldPoll?: boolean } = {}): Promise<CutRoom> {
  const org = await orgWithRoles(target);
  const owner = await person(target, "member", org.orgId);
  const member = await person(target, "member", org.orgId);
  const joiner = await person(target, "member", org.orgId);
  const room = await createChannel(target, owner, [member.userId]);
  const old: Message[] = [];
  for (let i = 0; i < (opts.oldCount ?? 3); i++) old.push(await say(target, owner, room.id, `old ${i}`));
  if (opts.pinOld) await json(await pin(target, owner, room.id, old[0].id), 200);
  const poll = opts.oldPoll ? await pollOk(target, owner, room.id, "old poll", ["a", "b"]) : null;
  await setHistoryOk(target, owner, room.id, false);
  await addMembersOk(target, owner, room.id, [joiner.userId]);
  return { org, owner, member, joiner, room, old, poll, cut: old.length + (poll === null ? 0 : 1) };
}

/** How often the W2-13 toggle has been audited in `orgId` (each test uses a fresh org). */
export async function historyAudits(target: ContractTarget, orgId: string): Promise<string[]> {
  return (await auditActions(target, orgId)).filter((a) => a === "conversation.history_visibility_changed");
}
