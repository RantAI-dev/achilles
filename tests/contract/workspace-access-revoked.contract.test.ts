// Contract for the access-loss hint frames: revoking a grant, removing a Space member, moving
// an asset out of a Space, and trashing an asset each frame the people who lost access on
// `user:{id}` — `permission.revoked`, or `asset.trashed` for a trash — carrying only the asset
// or Space id, never a title, and nobody else. The frame is a hint: these tests pin its shape
// and recipients, not the web's close decision.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectCamelCaseKeys } from "./harness.ts";
import { rows } from "./chat-fixtures.ts";
import { api, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { syncOrgTuples, type Asset, type Space } from "./workspace-fixtures.ts";
import { connect, type Frame, type Socket } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

const ASSETS = "/v1/workspace/assets";
const SPACES = "/v1/workspace/spaces";

interface DomainEvent {
  id: string;
  type: string;
  occurredAt: string;
  tenantId: string;
  data: Record<string, unknown>;
}

function isEvent(type: string, pred: (data: Record<string, unknown>) => boolean = () => true) {
  return (f: Frame) =>
    f.type === "event" && (f.event as DomainEvent).type === type && pred((f.event as DomainEvent).data);
}

async function nextEvent(socket: Socket, type: string, pred?: (data: Record<string, unknown>) => boolean): Promise<DomainEvent> {
  const frame = await socket.next(isEvent(type, pred), 5000);
  const event = frame.event as DomainEvent;
  expectCamelCaseKeys(event.data);
  return event;
}

function received(socket: Socket, type: string): DomainEvent[] {
  return socket.frames
    .filter((f) => f.type === "event" && (f.event as DomainEvent).type === type)
    .map((f) => f.event as DomainEvent);
}

/** On the server door, waits until every revocation row naming `objectId` is published, so the
 *  frames are on their way before a negative assertion. The demo door publishes in the handler,
 *  before the response returns, so there is nothing to wait for. */
async function settled(target: { name: string }, objectId: string): Promise<void> {
  if (target.name !== "server") return;
  const deadline = Date.now() + 10_000;
  for (;;) {
    const [row] = await rows<{ open: number }>(
      "SELECT count(*)::int AS open FROM outbox_events \
       WHERE event_type IN ('permission.revoked', 'asset.trashed') AND status <> 'published' \
         AND (payload->>'objectId' = $1 OR payload->>'assetId' = $1 OR aggregate_id = $1::uuid)",
      objectId,
    );
    if (row.open === 0) return;
    if (Date.now() > deadline) throw new Error("revocation rows are still unpublished");
    await Bun.sleep(20);
  }
}

async function withSockets<T>(sockets: Promise<Socket>[], body: (s: Socket[]) => Promise<T>): Promise<T> {
  const open = await Promise.all(sockets);
  try {
    return await body(open);
  } finally {
    for (const s of open) s.close();
  }
}

describeContract("workspace-sharing", (target) => {
  async function createAsset(caller: Person, title: string, spaceId?: string): Promise<Asset> {
    return json<Asset>(
      await api(target(), "POST", ASSETS, { cookie: caller.cookie, body: { kind: "doc", title, ...(spaceId ? { spaceId } : {}) } }),
      201,
    );
  }

  async function createPrivateSpace(caller: Person, name: string): Promise<Space> {
    return json<Space>(
      await api(target(), "POST", SPACES, { cookie: caller.cookie, body: { name, visibility: "private" } }),
      201,
    );
  }

  async function addSpaceMember(caller: Person, spaceId: string, userId: string): Promise<void> {
    const res = await api(target(), "PUT", `${SPACES}/${spaceId}/members/${userId}`, {
      cookie: caller.cookie,
      body: { role: "member" },
    });
    expect(res.status).toBe(200);
  }

  test("a revoked grant frames only its person, with the asset id and no title", async () => {
    const org = await orgWithRoles(target());
    const stranger = await person(target(), "member", org.orgId);
    await syncOrgTuples(target(), org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    const created = await api(target(), "POST", `${ASSETS}/${doc.id}/grants`, {
      cookie: org.owner.cookie,
      body: { email: org.member.email, role: "viewer" },
    });
    expect(created.status).toBe(201);

    await withSockets(
      [connect(target(), org.member), connect(target(), org.owner), connect(target(), stranger)],
      async ([memberSocket, ownerSocket, strangerSocket]) => {
        const list = await json<{ data: { id: string; subject: { id: string } }[] }>(
          await api(target(), "GET", `${ASSETS}/${doc.id}/grants`, { cookie: org.owner.cookie }),
          200,
        );
        const grant = list.data.find((g) => g.subject.id === org.member.userId);
        expect(grant).toBeTruthy();
        const res = await api(target(), "DELETE", `${ASSETS}/${doc.id}/grants/${grant!.id}`, {
          cookie: org.owner.cookie,
        });
        expect(res.status).toBe(204);

        const event = await nextEvent(memberSocket, "permission.revoked");
        expect(event.data).toEqual({ assetId: doc.id });
        await settled(target(), doc.id);
        expect(received(ownerSocket, "permission.revoked")).toEqual([]);
        expect(received(strangerSocket, "permission.revoked")).toEqual([]);
      },
    );
  });

  test("a removed Space member frames only that person, with the space id", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const space = await createPrivateSpace(org.owner, "Platform");
    await addSpaceMember(org.owner, space.id, org.member.userId);
    const doc = await createAsset(org.owner, "Roadmap", space.id);

    await withSockets(
      [connect(target(), org.member), connect(target(), org.owner)],
      async ([memberSocket, ownerSocket]) => {
        const res = await api(target(), "DELETE", `${SPACES}/${space.id}/members/${org.member.userId}`, {
          cookie: org.owner.cookie,
        });
        expect(res.status).toBe(204);

        const event = await nextEvent(memberSocket, "permission.revoked");
        expect(event.data).toEqual({ spaceId: space.id });
        await settled(target(), space.id);
        expect(received(ownerSocket, "permission.revoked")).toEqual([]);
        // And the asset read itself now refuses the member.
        expect((await api(target(), "GET", `${ASSETS}/${doc.id}`, { cookie: org.member.cookie })).status).toBe(404);
      },
    );
  });

  test("a lowered Space role frames only that person, with the space id", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const space = await createPrivateSpace(org.owner, "Platform");
    const raised = await api(target(), "PUT", `${SPACES}/${space.id}/members/${org.member.userId}`, {
      cookie: org.owner.cookie,
      body: { role: "manager" },
    });
    expect(raised.status).toBe(200);

    await withSockets(
      [connect(target(), org.member), connect(target(), org.owner)],
      async ([memberSocket, ownerSocket]) => {
        const loweredRes = await api(target(), "PUT", `${SPACES}/${space.id}/members/${org.member.userId}`, {
          cookie: org.owner.cookie,
          body: { role: "member" },
        });
        expect(loweredRes.status).toBe(200);

        const event = await nextEvent(memberSocket, "permission.revoked");
        expect(event.data).toEqual({ spaceId: space.id });
        await settled(target(), space.id);
        expect(received(ownerSocket, "permission.revoked")).toEqual([]);
      },
    );
  });

  test("a lowered grant role frames only its person, with the asset id", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    const created = await api(target(), "POST", `${ASSETS}/${doc.id}/grants`, {
      cookie: org.owner.cookie,
      body: { email: org.member.email, role: "editor" },
    });
    expect(created.status).toBe(201);
    const list = await json<{ data: { id: string; subject: { id: string } }[] }>(
      await api(target(), "GET", `${ASSETS}/${doc.id}/grants`, { cookie: org.owner.cookie }),
      200,
    );
    const grant = list.data.find((g) => g.subject.id === org.member.userId);
    expect(grant).toBeTruthy();

    await withSockets(
      [connect(target(), org.member), connect(target(), org.owner)],
      async ([memberSocket, ownerSocket]) => {
        const patched = await api(target(), "PATCH", `${ASSETS}/${doc.id}/grants/${grant!.id}`, {
          cookie: org.owner.cookie,
          body: { role: "viewer" },
        });
        expect(patched.status).toBe(200);

        const event = await nextEvent(memberSocket, "permission.revoked");
        expect(event.data).toEqual({ assetId: doc.id });
        await settled(target(), doc.id);
        expect(received(ownerSocket, "permission.revoked")).toEqual([]);
      },
    );
  });

  test("a trashed asset frames everyone with access, and nobody else", async () => {
    const org = await orgWithRoles(target());
    const stranger = await person(target(), "member", org.orgId);
    await syncOrgTuples(target(), org.orgId);
    const space = await createPrivateSpace(org.owner, "Platform");
    await addSpaceMember(org.owner, space.id, org.member.userId);
    const doc = await createAsset(org.owner, "Roadmap", space.id);

    await withSockets(
      [connect(target(), org.member), connect(target(), org.owner), connect(target(), stranger)],
      async ([memberSocket, ownerSocket, strangerSocket]) => {
        const res = await api(target(), "POST", `${ASSETS}/${doc.id}/trash`, { cookie: org.owner.cookie });
        expect(res.status).toBe(200);

        for (const socket of [memberSocket, ownerSocket]) {
          const event = await nextEvent(socket, "asset.trashed");
          expect(event.data).toEqual({ assetId: doc.id, broad: true });
        }
        await settled(target(), doc.id);
        expect(received(strangerSocket, "asset.trashed")).toEqual([]);
        expect(received(strangerSocket, "permission.revoked")).toEqual([]);
      },
    );
  });

  test("moving an asset to a Space the member cannot see frames the old Space's member", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const from = await createPrivateSpace(org.owner, "From");
    const to = await createPrivateSpace(org.owner, "To");
    await addSpaceMember(org.owner, from.id, org.member.userId);
    const doc = await createAsset(org.owner, "Roadmap", from.id);

    await withSockets([connect(target(), org.member)], async ([memberSocket]) => {
      const res = await api(target(), "POST", `${ASSETS}/${doc.id}/move`, {
        cookie: org.owner.cookie,
        body: { spaceId: to.id },
      });
      expect(res.status).toBe(200);

      const event = await nextEvent(memberSocket, "permission.revoked");
      expect(event.data).toEqual({ assetId: doc.id, broad: true });
      expect((await api(target(), "GET", `${ASSETS}/${doc.id}`, { cookie: org.member.cookie })).status).toBe(404);
    });
  });

  test("a revoked grant still leaves the file open when access remains another way", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const space = await createPrivateSpace(org.owner, "Platform");
    await addSpaceMember(org.owner, space.id, org.member.userId);
    await addSpaceMember(org.owner, space.id, org.admin.userId);
    const doc = await createAsset(org.owner, "Roadmap", space.id);
    const created = await api(target(), "POST", `${ASSETS}/${doc.id}/grants`, {
      cookie: org.owner.cookie,
      body: { email: org.admin.email, role: "viewer" },
    });
    expect(created.status).toBe(201);

    await withSockets([connect(target(), org.admin)], async ([adminSocket]) => {
      const list = await json<{ data: { id: string; subject: { id: string } }[] }>(
        await api(target(), "GET", `${ASSETS}/${doc.id}/grants`, { cookie: org.owner.cookie }),
        200,
      );
      const grant = list.data.find((g) => g.subject.id === org.admin.userId);
      expect(grant).toBeTruthy();
      const res = await api(target(), "DELETE", `${ASSETS}/${doc.id}/grants/${grant!.id}`, {
        cookie: org.owner.cookie,
      });
      expect(res.status).toBe(204);

      // The hint arrives, and the read still answers: the web keeps the file open.
      const event = await nextEvent(adminSocket, "permission.revoked");
      expect(event.data).toEqual({ assetId: doc.id });
      expect(
        (await api(target(), "GET", `${ASSETS}/${doc.id}`, { cookie: org.admin.cookie })).status
      ).toBe(200);
    });
  });

  test("a missed frame is not replayed on reconnect; the next read refuses", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    const created = await api(target(), "POST", `${ASSETS}/${doc.id}/grants`, {
      cookie: org.owner.cookie,
      body: { email: org.member.email, role: "viewer" },
    });
    expect(created.status).toBe(201);
    const list = await json<{ data: { id: string; subject: { id: string } }[] }>(
      await api(target(), "GET", `${ASSETS}/${doc.id}/grants`, { cookie: org.owner.cookie }),
      200,
    );
    const grant = list.data.find((g) => g.subject.id === org.member.userId);
    expect(grant).toBeTruthy();

    // The member is offline when the grant is revoked, so the hint never reaches them.
    const offline = await connect(target(), org.member);
    offline.close();
    const res = await api(target(), "DELETE", `${ASSETS}/${doc.id}/grants/${grant!.id}`, {
      cookie: org.owner.cookie,
    });
    expect(res.status).toBe(204);
    await settled(target(), doc.id);

    await withSockets([connect(target(), org.member)], async ([memberSocket]) => {
      await Bun.sleep(300);
      expect(received(memberSocket, "permission.revoked")).toEqual([]);
      expect(
        (await api(target(), "GET", `${ASSETS}/${doc.id}`, { cookie: org.member.cookie })).status
      ).toBe(404);
    });
  });
});
