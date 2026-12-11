// W1-7 acceptance: the guest matrix (plan rows G1-G11). A guest sees and acts only inside
// conversations it was invited to, through a direct `guest` tuple; a userset never reaches it.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles, person } from "./org-fixtures.ts";
import {
  type Conversation,
  createChannel,
  externalPair,
  fields,
  getConversation,
  listAll,
  markRead,
  messagesPage,
  openDm,
  readyBlob,
  rows,
  say,
  send,
  tuple,
} from "./chat-fixtures.ts";
import { connect } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

describeContract("chat", (target) => {
  async function setup() {
    const org = await orgWithRoles(target());
    const joined = await createChannel(target(), org.member, [org.guest.userId, org.admin.userId]);
    const other = await createChannel(target(), org.member, [org.admin.userId]);
    return { org, joined, other };
  }

  test("G1: a guest lists only conversations it was added to, each through a direct guest tuple", async () => {
    const { org, joined } = await setup();
    expect((await listAll(target(), org.guest)).map((c) => c.id)).toEqual([joined.id]);
    // Permission tuples are PostgreSQL rows; the demo store has no tuple table to read (W1-9).
    if (target().name !== "server") return;
    const tuples = await rows<{ subject_type: string; subject_relation: string | null }>(
      "SELECT subject_type, subject_relation FROM permission_tuples WHERE org_id = $1 AND object_type = 'conversation' AND object_id = $2 AND subject_id = $3",
      org.orgId,
      joined.id,
      org.guest.userId,
    );
    expect(tuples).toEqual([{ subject_type: "guest", subject_relation: null }]);
  });

  test("G2: every route on a conversation the guest did not join is 404", async () => {
    const { org, other } = await setup();
    const blob = await readyBlob(target(), org.member);
    await json(await send(target(), org.member, other.id, { body: "file", attachmentIds: [blob.id] }), 201);
    const g = org.guest;
    await expectErrorEnvelope(await api(target(), "GET", `/v1/conversations/${other.id}`, { cookie: g.cookie }), "not_found");
    await expectErrorEnvelope(await messagesPage(target(), g, other.id), "not_found");
    await expectErrorEnvelope(await api(target(), "GET", `/v1/conversations/${other.id}/members`, { cookie: g.cookie }), "not_found");
    await expectErrorEnvelope(await markRead(target(), g, other.id, 1), "not_found");
    await expectErrorEnvelope(await send(target(), g, other.id, { body: "let me in" }), "not_found");
    await expectErrorEnvelope(
      await api(target(), "GET", `/v1/conversations/${other.id}/attachments/${blob.id}/download`, { cookie: g.cookie }),
      "not_found",
    );
  });

  test("G3, G6: a guest cannot create a channel or an ext_dm", async () => {
    const org = await orgWithRoles(target());
    const create = (body: unknown) => api(target(), "POST", "/v1/conversations", { cookie: org.guest.cookie, body });
    await expectErrorEnvelope(await create({ kind: "channel", name: "mine" }), "permission_denied");
    await expectErrorEnvelope(await create({ kind: "ext_dm", userId: org.member.userId }), "permission_denied");
    // The guest check comes before the userId check (decision 14, endpoint 4).
    await expectErrorEnvelope(await create({ kind: "ext_dm", userId: "nope" }), "permission_denied");
  });

  test("G4: a guest opens a dm with a collaborator", async () => {
    const { org } = await setup();
    const dm = await json<Conversation>(await openDm(target(), org.guest, "dm", org.member.userId), 201);
    expect(dm.peer?.userId).toBe(org.member.userId);
    expect(dm.hasExternalGuests).toBe(true);
    expect((await listAll(target(), org.member)).map((c) => c.id)).toContain(dm.id);
  });

  test("G5: a guest cannot open a dm with a non-collaborator, another guest, or someone in another org", async () => {
    const { org, joined } = await setup();
    const otherGuest = await person(target(), "guest", org.orgId);
    await json(
      await api(target(), "POST", `/v1/conversations/${joined.id}/members`, { cookie: org.member.cookie, body: { userIds: [otherGuest.userId] } }),
      200,
    );
    const outsider = await person(target(), "member");
    for (const userId of [org.owner.userId, otherGuest.userId, outsider.userId]) {
      await expectErrorEnvelope(await openDm(target(), org.guest, "dm", userId), "not_found");
    }
    expect(await fields(await openDm(target(), org.guest, "dm", org.guest.userId))).toContain("/userId");
  });

  test("G7: a guest cannot add members, even to a conversation it joined", async () => {
    const { org, joined } = await setup();
    const res = await api(target(), "POST", `/v1/conversations/${joined.id}/members`, {
      cookie: org.guest.cookie,
      body: { userIds: [org.owner.userId] },
    });
    await expectErrorEnvelope(res, "permission_denied");
  });

  test("G8: a guest sends and reads in a joined channel", async () => {
    const { org, joined } = await setup();
    await say(target(), org.member, joined.id, "welcome");
    expect((await say(target(), org.guest, joined.id, "thanks")).seq).toBe(2);
    const page = await json<{ data: { seq: number }[] }>(await messagesPage(target(), org.guest, joined.id), 200);
    expect(page.data.map((m) => m.seq)).toEqual([1, 2]);
    expect(await json(await markRead(target(), org.guest, joined.id, 2), 200)).toMatchObject({ lastReadSeq: 2, unreadCount: 0 });
  });

  test("G9: a guest's socket gets message.created only for joined conversations", async () => {
    const { org, joined, other } = await setup();
    const socket = await connect(target(), org.guest);
    try {
      await say(target(), org.member, other.id, "secret");
      const visible = await say(target(), org.member, joined.id, "hello guest");
      const frame = await socket.next((f) => f.type === "event" && (f.event as { type: string }).type === "message.created");
      const event = frame.event as { type: string; data: { conversationId: string; message: { id: string } } };
      expect(event.type).toBe("message.created");
      expect(event.data.conversationId).toBe(joined.id);
      expect(event.data.message.id).toBe(visible.id);
      // The visible frame awaited above is the sentinel: its outbox row is newer than the
      // secret message's, so the dispatcher has already passed on the secret to this socket
      // (or correctly never sent it).
      const leaked = socket.frames.filter((f) => JSON.stringify(f).includes(other.id));
      expect(leaked).toEqual([]);
    } finally {
      socket.close();
    }
  });

  test("G10: a guest downloads an attachment in a joined conversation", async () => {
    const { org, joined } = await setup();
    const blob = await readyBlob(target(), org.member);
    await json(await send(target(), org.member, joined.id, { body: "file", attachmentIds: [blob.id] }), 201);
    const res = await api(target(), "GET", `/v1/conversations/${joined.id}/attachments/${blob.id}/download`, { cookie: org.guest.cookie });
    expect(res.status).toBe(200);
    // The blob itself stays closed to the guest: access comes only through the conversation.
    const direct = await api(target(), "GET", `/v1/blobs/${blob.id}/download`, { cookie: org.guest.cookie });
    expect([403, 404]).toContain(direct.status);
    // Permission tuples are PostgreSQL rows; the demo store has no tuple table to read (W1-9).
    if (target().name === "server") {
      expect(await rows("SELECT 1 FROM permission_tuples WHERE object_type = 'blob' AND object_id = $1 AND subject_id = $2", blob.id, org.guest.userId)).toEqual([]);
    }
  });

  test("G11: a roster row plus a userset tuple, without a direct guest tuple, grants a guest nothing", async () => {
    // The setup writes tuples and roster rows by SQL, which only the server target has; the demo store
    // has no userset model to fake (W1-9 plan decision 10). It runs in full on the server.
    if (target().name !== "server") return;
    const { org, joined, other } = await setup();
    const teamId = Bun.randomUUIDv7();
    await tuple(org.orgId, other.id, "team", teamId, "member");
    // A guest's own id as a `user` team member: the guest subject still never takes the userset hop.
    await rows(
      "INSERT INTO permission_tuples (id, org_id, object_type, object_id, relation, subject_type, subject_id) VALUES ($1, $2, 'team', $3, 'member', 'user', $4)",
      Bun.randomUUIDv7(),
      org.orgId,
      teamId,
      org.guest.userId,
    );
    await rows(
      "INSERT INTO conversation_members (id, conversation_id, org_id, user_id) VALUES ($1, $2, $3, $4)",
      Bun.randomUUIDv7(),
      other.id,
      org.orgId,
      org.guest.userId,
    );
    expect((await listAll(target(), org.guest)).map((c) => c.id)).not.toContain(other.id);
    await expectErrorEnvelope(await api(target(), "GET", `/v1/conversations/${other.id}`, { cookie: org.guest.cookie }), "not_found");
    await expectErrorEnvelope(await send(target(), org.guest, other.id, { body: "via team" }), "not_found");
    // Socket delivery follows the same rule: a roster row without a direct tuple receives nothing.
    const socket = await connect(target(), org.guest);
    try {
      await say(target(), org.member, other.id, "members only");
      // Sentinel on the same socket, through the joined room: its frame proves the dispatcher
      // has already passed on the "members only" row to this socket (or correctly never sent it).
      const visible = await say(target(), org.member, joined.id, "sentinel");
      await socket.next((f) => JSON.stringify(f).includes(visible.id));
      expect(socket.frames.filter((f) => JSON.stringify(f).includes(other.id))).toEqual([]);
    } finally {
      socket.close();
    }
  });

  test("G6: a guest is never part of an ext_dm, and an ext_dm with a member is not visible to that org's guests", async () => {
    const [a, b] = await externalPair(target());
    const ext = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
    const guest = await person(target(), "guest", a.orgId);
    expect((await listAll(target(), guest)).map((c) => c.id)).toEqual([]);
    await expectErrorEnvelope(await api(target(), "GET", `/v1/conversations/${ext.id}`, { cookie: guest.cookie }), "not_found");
    expect((await getConversation(target(), a, ext.id)).hasExternalGuests).toBe(false);
  });
});
