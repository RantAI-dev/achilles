// W1-6 acceptance: the WebSocket ticket, the upgrade, the auth frame, screen-scoped presence and
// logout. Numbers in test names are the plan's behaviours. Written by the lead before the build.
import { describe, expect, test } from "bun:test";

import { CORS_ORIGIN, EVIL_ORIGIN, exec, serverFixtures, WEB_ORIGIN } from "./fixtures.ts";
import { type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, deactivateInDb, orgWithRoles, person, type Person, signIn } from "./org-fixtures.ts";
import {
  asResponse,
  connect,
  expectErrorClose,
  type Frame,
  logout,
  openWith,
  rawUpgrade,
  Socket,
  ticketFor,
} from "./ws-fixtures.ts";

const TICKET = /^[A-Za-z0-9_-]{43}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// The offline grace is 5 s (behaviour 26); allow scheduling slack on top.
const OFFLINE_WAIT_MS = 8000;

function snapshotOf(frame: Frame): { userId: string; status: string }[] {
  expect(Object.keys(frame).sort()).toEqual(["type", "users"]);
  return frame.users as { userId: string; status: string }[];
}

async function watch(socket: Socket, userIds: string[]): Promise<{ userId: string; status: string }[]> {
  socket.send({ type: "presence.watch", userIds });
  return snapshotOf(await socket.next((f) => f.type === "presence.snapshot"));
}

function changed(userId: string, status: string) {
  return (f: Frame) => f.type === "presence.changed" && f.userId === userId && f.status === status;
}

describeContract("realtime", (target) => {
  describe("POST /v1/ws-ticket", () => {
    test("2: no session is 401 unauthenticated", async () => {
      const res = await target().fetch("/v1/ws-ticket", { method: "POST", headers: { origin: WEB_ORIGIN } });
      await expectErrorEnvelope(res, "unauthenticated");
    });

    test("3: a session with a foreign, null or missing Origin is 403 permission_denied", async () => {
      const who = await person(target(), "member");
      for (const origin of [EVIL_ORIGIN, "null", undefined]) {
        const headers: Record<string, string> = { cookie: `achilles_session=${who.cookie}` };
        if (origin !== undefined) headers.origin = origin;
        const res = await target().fetch("/v1/ws-ticket", { method: "POST", headers });
        await expectErrorEnvelope(res, "permission_denied");
      }
    });

    test("4: success is 201, no-store, exactly { ticket, expiresAt } 30 s ahead", async () => {
      const who = await person(target(), "member");
      const before = Date.now();
      const res = await target().fetch("/v1/ws-ticket", {
        method: "POST",
        headers: { origin: WEB_ORIGIN, cookie: `achilles_session=${who.cookie}` },
      });
      expect(res.status).toBe(201);
      expect(res.headers.get("cache-control") ?? "").toContain("no-store");
      const body = (await res.json()) as Record<string, string>;
      expect(Object.keys(body).sort()).toEqual(["expiresAt", "ticket"]);
      expect(body.ticket).toMatch(TICKET);
      expect(body.expiresAt).toMatch(INSTANT);
      const ttl = Date.parse(body.expiresAt) - before;
      expect(ttl).toBeGreaterThan(28_000);
      expect(ttl).toBeLessThanOrEqual(31_000);
      expect(await ticketFor(target(), who)).not.toBe(body.ticket);
    });
  });
});

// The rest talks to the socket directly, so it runs against the server only.
describe("realtime socket (server)", () => {
  const server: ContractTarget = {
    name: "server",
    fetch: (path, init) => fetch(new URL(path, process.env.CONTRACT_BASE_URL), init),
    fixtures: serverFixtures,
  };

  describe("GET /v1/ws upgrade", () => {
    test("8: a ticket or token in the query is 400 invalid_request, even with an allowed Origin", async () => {
      for (const query of ["?ticket=abc", "?token=abc", "?a=1&ticket="]) {
        const res = await rawUpgrade({ pathAndQuery: `/v1/ws${query}`, origins: [WEB_ORIGIN] });
        await expectErrorEnvelope(asResponse(res), "invalid_request");
      }
    });

    test("9: a missing, null, foreign or repeated Origin is 403 permission_denied", async () => {
      for (const origins of [[], ["null"], [EVIL_ORIGIN], [WEB_ORIGIN, CORS_ORIGIN]]) {
        const res = await rawUpgrade({ origins });
        await expectErrorEnvelope(asResponse(res), "permission_denied");
      }
    });

    test("9: the origin comparison ignores ASCII case", async () => {
      const res = await rawUpgrade({ origins: [WEB_ORIGIN.toUpperCase()] });
      expect(res.status).toBe(101);
    });

    test("10: a plain GET that is not an upgrade is 400 invalid_request", async () => {
      const res = await rawUpgrade({ origins: [WEB_ORIGIN], upgrade: false });
      await expectErrorEnvelope(asResponse(res), "invalid_request");
    });
  });

  describe("auth frame", () => {
    test("14: a valid ticket gets exactly { type: ready, userId, orgId }", async () => {
      const who = await person(server, "member");
      const socket = await connect(server, who);
      socket.close();
    });

    test("1, 14: with ACHILLES_WS_ALLOWED_ORIGINS unset a CORS origin may open the socket", async () => {
      const who = await person(server, "member");
      const socket = await connect(server, who, CORS_ORIGIN);
      socket.close();
    });

    test("7, 12: a ticket redeemed once fails the second time with 4401", async () => {
      const who = await person(server, "member");
      const ticket = await ticketFor(server, who);
      const first = await openWith(ticket);
      await first.next((f) => f.type === "ready");
      const second = await openWith(ticket);
      await expectErrorClose(second, "unauthenticated", 4401);
      first.close();
    });

    test("12: an unknown ticket is 4401", async () => {
      const socket = await openWith("A".repeat(43));
      await expectErrorClose(socket, "unauthenticated", 4401);
    });

    test("12: a first frame that is not auth is 4401", async () => {
      const socket = new Socket();
      await socket.opened;
      socket.send({ type: "ping" });
      await expectErrorClose(socket, "unauthenticated", 4401);
    });

    test("12: an auth frame with an unknown field is 4401", async () => {
      const who = await person(server, "member");
      const ticket = await ticketFor(server, who);
      const socket = new Socket();
      await socket.opened;
      socket.send({ type: "auth", ticket, extra: 1 });
      await expectErrorClose(socket, "unauthenticated", 4401);
    });

    test(
      "12: no auth frame within 5 s closes with 4401",
      async () => {
        const socket = new Socket();
        await socket.opened;
        await expectErrorClose(socket, "unauthenticated", 4401, 8000);
      },
      { timeout: 12_000 },
    );

    test("13: a ticket issued from another origin is 4401", async () => {
      const who = await person(server, "member");
      const ticket = await ticketFor(server, who, WEB_ORIGIN);
      const socket = await openWith(ticket, CORS_ORIGIN);
      await expectErrorClose(socket, "unauthenticated", 4401);
    });

    test("13: a ticket whose session signed out before redeeming is 4401", async () => {
      const who = await person(server, "member");
      const ticket = await ticketFor(server, who);
      await logout(server, who);
      const socket = await openWith(ticket);
      await expectErrorClose(socket, "unauthenticated", 4401);
    });
  });

  describe("frames", () => {
    test("21: ping gets exactly { type: pong }", async () => {
      const socket = await connect(server, await person(server, "member"));
      socket.send({ type: "ping" });
      expect(await socket.next((f) => f.type === "pong")).toEqual({ type: "pong" });
      socket.close();
    });

    test("18: unknown type, unknown field, bad JSON and binary frames close with 4400", async () => {
      const who = await person(server, "member");
      const bad: (string | Uint8Array)[] = [
        JSON.stringify({ type: "nope" }),
        JSON.stringify({ type: "ping", extra: true }),
        "{not json",
        new Uint8Array([1, 2, 3]),
      ];
      for (const frame of bad) {
        const socket = await connect(server, who);
        socket.ws.send(frame);
        await expectErrorClose(socket, "invalid_request", 4400);
      }
    });

    test("19: a text message over 16 KiB gets payload_too_large and 1009", async () => {
      const socket = await connect(server, await person(server, "member"));
      socket.send({ type: "presence.watch", userIds: [], pad: "x".repeat(17 * 1024) });
      await expectErrorClose(socket, "payload_too_large", 1009);
    });
  });

  describe("presence", () => {
    test("22, 23, 25: the snapshot lists visible ids in request order and omits the rest", async () => {
      const org = await orgWithRoles(server);
      const foreign = await person(server, "member");
      const socket = await connect(server, org.member);
      const unknown = Bun.randomUUIDv7();
      const users = await watch(socket, [
        org.admin.userId,
        foreign.userId,
        org.member.userId,
        unknown,
        org.guest.userId,
        org.admin.userId,
      ]);
      expect(users).toEqual([
        { userId: org.admin.userId, status: "offline" },
        { userId: org.member.userId, status: "online" },
        { userId: org.guest.userId, status: "offline" },
      ]);
      socket.close();
    });

    test("25: a guest sees only themself", async () => {
      const org = await orgWithRoles(server);
      const socket = await connect(server, org.guest);
      const users = await watch(socket, [org.owner.userId, org.guest.userId, org.member.userId]);
      expect(users).toEqual([{ userId: org.guest.userId, status: "online" }]);
      socket.close();
    });

    test("25: a deactivated member is not visible", async () => {
      const org = await orgWithRoles(server);
      await deactivateInDb(server, org.orgId, org.admin.userId);
      const socket = await connect(server, org.member);
      expect(await watch(socket, [org.admin.userId])).toEqual([]);
      socket.close();
    });

    test("25: an accepted external contact is visible; pending, blocked or deactivated ones are not", async () => {
      const me = await person(server, "member");
      // The four contacts only need a user row. Each `person` also signs in, and every user costs an
      // argon2 hash, so creating them one signed-in person at a time took longer than the 5 s test
      // timeout on a busy machine. Creating them concurrently, without signing in, keeps the test
      // to the one sign-in it uses.
      const [accepted, pending, blocked, deactivated] = await Promise.all(
        [0, 1, 2, 3].map(() => server.fixtures.createUser({ role: "member" })),
      );
      const row = (contact: { userId: string; orgId: string; email: string }, status: string) =>
        exec(
          `INSERT INTO contact_connections
             (id, org_id, user_id, contact_user_id, contact_org_id, contact_email, contact_email_normalized, direction, status)
           VALUES ($1, $2, $3, $4, $5, $6, $6, 'outgoing', $7)`,
          Bun.randomUUIDv7(),
          me.orgId,
          me.userId,
          contact.userId,
          contact.orgId,
          contact.email.toLowerCase(),
          status,
        );
      await row(accepted, "accepted");
      await row(pending, "pending");
      await row(blocked, "blocked");
      await row(deactivated, "accepted");
      await deactivateInDb(server, deactivated.orgId, deactivated.userId);
      const socket = await connect(server, me);
      expect(await watch(socket, [accepted.userId, pending.userId, blocked.userId, deactivated.userId])).toEqual([
        { userId: accepted.userId, status: "offline" },
      ]);
      socket.close();
    });

    test(
      "24, 26: a watched user going online and offline is pushed; an unwatched one is not",
      async () => {
        const org = await orgWithRoles(server);
        const watcher = await connect(server, org.member);
        expect(await watch(watcher, [org.admin.userId])).toEqual([{ userId: org.admin.userId, status: "offline" }]);

        const unwatched = await connect(server, org.owner);
        const admin = await connect(server, org.admin);
        await watcher.next(changed(org.admin.userId, "online"));

        admin.close();
        await watcher.next(changed(org.admin.userId, "offline"), OFFLINE_WAIT_MS);
        unwatched.close();
        // Exception: no same-path sentinel exists for this absence. Presence reaches a
        // socket through a separate forwarder task per watched user
        // (crates/achilles-realtime/src/socket/presence_watch.rs), with no FIFO across
        // users, and subscribing to the owner to observe its forwarder would change what
        // is tested. The admin transitions above are the existing barrier; unlike the
        // chat sentinels they do not prove cross-user ordering.
        expect(watcher.frames.filter((f) => f.userId === org.owner.userId)).toEqual([]);
        watcher.close();
      },
      { timeout: 15_000 },
    );

    test("22: a new watch replaces the set", async () => {
      const org = await orgWithRoles(server);
      const watcher = await connect(server, org.member);
      await watch(watcher, [org.admin.userId]);
      expect(await watch(watcher, [org.owner.userId])).toEqual([{ userId: org.owner.userId, status: "offline" }]);
      const admin = await connect(server, org.admin);
      const owner = await connect(server, org.owner);
      await watcher.next(changed(org.owner.userId, "online"));
      // Same exception as above: the admin's forwarder was replaced by the new watch, so
      // no frame through it can bound this absence, and the owner's forwarder is a
      // different task with no cross-user FIFO.
      expect(watcher.frames.filter((f) => f.userId === org.admin.userId)).toEqual([]);
      admin.close();
      owner.close();
      watcher.close();
    });

    test("22: more than 100 ids or a non-UUID closes with 4400", async () => {
      const who = await person(server, "member");
      const many = Array.from({ length: 101 }, () => Bun.randomUUIDv7());
      for (const userIds of [many, ["not-a-uuid"]]) {
        const socket = await connect(server, who);
        socket.send({ type: "presence.watch", userIds });
        await expectErrorClose(socket, "invalid_request", 4400);
      }
    });

    test("22: exactly 100 distinct ids is accepted", async () => {
      const socket = await connect(server, await person(server, "member"));
      const hundred = Array.from({ length: 100 }, () => Bun.randomUUIDv7());
      expect(await watch(socket, hundred)).toEqual([]);
      socket.close();
    });
  });

  describe("session lifecycle", () => {
    test("32: signing out closes that session's sockets with 4401 and leaves the user's other session open", async () => {
      const member = await person(server, "member");
      const otherSession: Person = { ...member, cookie: await signIn(server, member.email) };
      const other = await connect(server, otherSession);
      const socket = await connect(server, member);
      await logout(server, member);
      await expectErrorClose(socket, "unauthenticated", 4401);
      other.send({ type: "ping" });
      await other.next((f) => f.type === "pong");
      other.close();
    });

    test("32: deactivating a member through the admin API closes their sockets with 4401", async () => {
      const org = await orgWithRoles(server);
      const socket = await connect(server, org.member);
      const res = await api(server, "POST", `/v1/admin/users/${org.member.userId}/deactivate`, { cookie: org.admin.cookie });
      expect(res.status).toBeLessThan(300);
      await expectErrorClose(socket, "unauthenticated", 4401);
    });
  });
});
