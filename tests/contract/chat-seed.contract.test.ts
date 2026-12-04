// W1-7 acceptance for `achilles-server seed-dev` (plan decision 13): the starter conversations and
// messages in fixtures/chat.json load with their ids, contiguous seq, the right org on every member
// row and tuple, read cursors from unreadByUser, and published outbox rows; conflicts stop the seed
// before any write. The second-run and refusal cases of seed-dev.contract.test.ts cover the chat
// tables too, through their whole-database snapshot. Written by the lead before the build; do not
// edit to make them pass.
import { afterAll, describe, expect, test } from "bun:test";

import {
  ALL_USERS,
  dropCreatedDatabases,
  expectQuietSuccess,
  fixture,
  freshDatabase,
  login,
  ORG,
  query,
  seed,
  SLOW,
  snapshot,
  startServer,
} from "./seed-fixtures.ts";
import { WEB_ORIGIN } from "./fixtures.ts";

afterAll(dropCreatedDatabases, SLOW);

interface ChatFixture {
  conversations: {
    id: string;
    kind: "channel" | "dm" | "ext_dm";
    name: string | null;
    description: string;
    createdBy: string;
    memberIds: string[];
    unreadByUser: Record<string, number>;
  }[];
  messages: { id: string; conversationId: string; senderId: string; body: string }[];
}

const CHAT = fixture<ChatFixture>("chat.json");
const orgOf = (userId: string) => ALL_USERS.find((u) => u.id === userId)?.orgId ?? "missing";
const roleOf = (userId: string) => ALL_USERS.find((u) => u.id === userId)?.orgRole ?? "missing";
const messagesOf = (id: string) => CHAT.messages.filter((m) => m.conversationId === id);

function dmKey(c: ChatFixture["conversations"][number]): string | null {
  if (c.kind === "channel") return null;
  if (c.kind === "dm") {
    const [x, y] = [...c.memberIds].sort();
    return `org:${ORG.id}:${x}:${y}`;
  }
  const [x, y] = c.memberIds.map((id) => `${orgOf(id)}/${id}`).sort();
  return `ext:${x}:${y}`;
}

describe("seed-dev chat (server binary)", () => {
  test("the first run loads every conversation, member, tuple, message and read cursor", async () => {
    const db = await freshDatabase();
    expectQuietSuccess(seed(db));

    const conversations = await query<{ id: string; org_id: string | null; kind: string; name: string | null; description: string; dm_key: string | null; created_by: string }>(
      db,
      "SELECT id::text, org_id::text, kind, name, description, dm_key, created_by::text FROM conversations ORDER BY id",
    );
    expect(conversations).toEqual(
      CHAT.conversations
        .map((c) => ({
          id: c.id,
          org_id: c.kind === "ext_dm" ? null : ORG.id,
          kind: c.kind,
          name: c.name,
          description: c.description,
          dm_key: dmKey(c),
          created_by: c.createdBy,
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    );

    for (const c of CHAT.conversations) {
      const total = messagesOf(c.id).length;
      const roster = await query<{ user_id: string; org_id: string; last_read_seq: string }>(
        db,
        "SELECT user_id::text, org_id::text, last_read_seq::text FROM conversation_members WHERE conversation_id = $1 ORDER BY user_id",
        c.id,
      );
      expect(roster).toEqual(
        [...c.memberIds].sort().map((id) => ({
          user_id: id,
          org_id: orgOf(id),
          last_read_seq: String(Math.max(0, total - (c.unreadByUser[id] ?? 0))),
        })),
      );
      const tuples = await query<{ org_id: string; subject_type: string; subject_id: string; relation: string }>(
        db,
        "SELECT org_id::text, subject_type, subject_id::text, relation FROM permission_tuples \
         WHERE object_type = 'conversation' AND object_id = $1 ORDER BY subject_id",
        c.id,
      );
      expect(tuples).toEqual(
        [...c.memberIds].sort().map((id) => ({
          org_id: orgOf(id),
          subject_type: roleOf(id) === "guest" ? "guest" : "user",
          subject_id: id,
          relation: "member",
        })),
      );
      const stored = await query<{ id: string; seq: string; sender_id: string; sender_org_id: string; body: string }>(
        db,
        "SELECT id::text, seq::text, sender_id::text, sender_org_id::text, body FROM messages WHERE conversation_id = $1 ORDER BY seq",
        c.id,
      );
      expect(stored).toEqual(
        messagesOf(c.id).map((m, i) => ({ id: m.id, seq: String(i + 1), sender_id: m.senderId, sender_org_id: orgOf(m.senderId), body: m.body })),
      );
      const [counter] = await query<{ last_seq: string }>(db, "SELECT last_seq::text FROM chat_channel_counters WHERE conversation_id = $1", c.id);
      expect(counter.last_seq).toBe(String(total));
    }

    const pending = await query<{ n: number }>(db, "SELECT count(*)::int AS n FROM outbox_events WHERE status <> 'published'");
    expect(pending[0].n).toBe(0);
  }, SLOW);

  test("a seeded person sees the starter chat over HTTP with the seeded unread counts", async () => {
    const db = await freshDatabase();
    expectQuietSuccess(seed(db));
    const alex = CHAT.conversations[0].memberIds[0];
    const email = ALL_USERS.find((u) => u.id === alex)?.email ?? "";
    const server = await startServer(db);
    try {
      const session = await login(server.base, email);
      expect(session.status).toBe(200);
      const get = async <T>(path: string): Promise<T> => {
        const res = await fetch(`${server.base}${path}`, { headers: { origin: WEB_ORIGIN, cookie: session.cookie } });
        expect(res.status, path).toBe(200);
        return (await res.json()) as T;
      };
      const list = await get<{ data: { id: string; unreadCount: number; lastSeq: number }[] }>("/v1/conversations?limit=200");
      const mine = CHAT.conversations.filter((c) => c.memberIds.includes(alex));
      expect(list.data.map((c) => c.id).sort()).toEqual(mine.map((c) => c.id).sort());
      for (const c of mine) {
        const row = list.data.find((r) => r.id === c.id);
        const total = messagesOf(c.id).length;
        expect(row?.lastSeq).toBe(total);
        expect(row?.unreadCount).toBe(total - Math.max(0, total - (c.unreadByUser[alex] ?? 0)));
        const page = await get<{ data: { id: string; body: string }[] }>(`/v1/conversations/${c.id}/messages?afterSeq=0&limit=100`);
        expect(page.data.map((m) => m.id)).toEqual(messagesOf(c.id).map((m) => m.id));
      }
    } finally {
      server.stop();
    }
  }, SLOW);

  test("a dm key taken by another conversation, or a changed message, stops the seed before any write", async () => {
    const dm = CHAT.conversations.find((c) => c.kind === "dm");
    const said = CHAT.messages.find((m) => m.conversationId === CHAT.conversations[0].id);
    if (!dm || !said) throw new Error("chat.json has no dm or no channel message");

    const db = await freshDatabase();
    expectQuietSuccess(seed(db));
    await query(db, "DELETE FROM conversations WHERE id = $1", dm.id);
    await query(
      db,
      "INSERT INTO conversations (id, org_id, kind, dm_key, created_by) VALUES ($1, $2, 'dm', $3, $4)",
      Bun.randomUUIDv7(),
      ORG.id,
      dmKey(dm),
      dm.createdBy,
    );
    const before = await snapshot(db);
    const out = seed(db);
    expect(out.exitCode, out.stderr).toBe(1);
    expect(out.stdout).toBe("");
    expect(out.stderr.split("\n").filter((line) => line.startsWith("seed-dev error: ")).length).toBe(1);
    expect(await snapshot(db)).toEqual(before);

    const db2 = await freshDatabase();
    expectQuietSuccess(seed(db2));
    await query(db2, "UPDATE messages SET body = 'edited' WHERE id = $1", said.id);
    const before2 = await snapshot(db2);
    const out2 = seed(db2);
    expect(out2.exitCode, out2.stderr).toBe(1);
    expect(await snapshot(db2)).toEqual(before2);
  }, SLOW);
});
