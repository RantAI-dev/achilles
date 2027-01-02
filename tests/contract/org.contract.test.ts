// Contract for W1-4 minimal admin and the internal directory: invites, deactivation, reactivation,
// admin-issued password resets, reporting lines, and what each role may see. Written by the lead
// before the build; do not edit to make them pass. Behaviour numbers refer to the W1-4 plan.
// W1-8b: setup that has no endpoint goes through target().fixtures, so the suite also runs against the
// demo transport (harness.ts); no assertion changed.
import { expect, setDefaultTimeout, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import { PASSWORD, uniqueEmail } from "./fixtures.ts";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { allPages, api, auditActions, invitedPerson, json, orgWithRoles, person, signIn } from "./org-fixtures.ts";

interface AdminUser {
  id: string;
  email: string;
  displayName: string;
  role: string;
  status: "invited" | "active" | "deactivated";
  managerId: string | null;
  createdAt: string;
}

interface DirectoryEntry {
  id: string;
  displayName: string;
  email: string;
  role: string;
  managerId: string | null;
  teamIds: string[];
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

describeContract("admin", (target) => {
  test("openapi.json documents the admin and directory paths", () => {
    expect(Object.keys(openapi.paths)).toEqual(
      expect.arrayContaining([
        "/v1/admin/users",
        "/v1/admin/users/invites",
        "/v1/admin/users/{userId}",
        "/v1/admin/users/{userId}/deactivate",
        "/v1/admin/users/{userId}/reactivate",
        "/v1/admin/users/{userId}/password-reset",
        "/v1/contacts/directory",
        "/v1/contacts/directory/{userId}",
      ]),
    );
  });

  test("every admin route needs a session", async () => {
    await expectErrorEnvelope(await api(target(), "GET", "/v1/admin/users"), "unauthenticated");
    await expectErrorEnvelope(
      await api(target(), "POST", "/v1/admin/users/invites", { body: { email: uniqueEmail(), displayName: "X", role: "member" } }),
      "unauthenticated",
    );
  });

  test("1: GET /v1/admin/users lists every membership of the caller's org and nothing else", async () => {
    const org = await orgWithRoles(target());
    const invited = await invitedPerson(target(), org.orgId);
    const other = await orgWithRoles(target());
    const rows = await allPages<AdminUser>(target(), org.admin.cookie, "/v1/admin/users");
    const ids = rows.map((r) => r.id).sort();
    expect(ids).toEqual([org.owner.userId, org.admin.userId, org.member.userId, org.guest.userId, invited.userId].sort());
    expect(ids).not.toContain(other.owner.userId);
    const row = rows.find((r) => r.id === invited.userId);
    expect(row?.status).toBe("invited");
    expect(rows.find((r) => r.id === org.guest.userId)?.role).toBe("guest");
    for (const r of rows) {
      expect(Object.keys(r).sort()).toEqual(["createdAt", "displayName", "email", "id", "managerId", "role", "status"]);
      expect(r.createdAt).toMatch(ISO);
      expectCamelCaseKeys(r);
    }
  });

  test("1: lists are pages with a nextCursor, ordered by user id", async () => {
    const org = await orgWithRoles(target());
    const res = await api(target(), "GET", "/v1/admin/users?limit=2", { cookie: org.owner.cookie });
    const page = await json<{ data: AdminUser[]; nextCursor: string | null }>(res, 200);
    expect(Object.keys(page).sort()).toEqual(["data", "nextCursor"]);
    expect(page.data.length).toBe(2);
    expect(typeof page.nextCursor).toBe("string");
    const all = await allPages<AdminUser>(target(), org.owner.cookie, "/v1/admin/users", 1);
    const ids = all.map((r) => r.id);
    expect(ids).toEqual([...ids].sort());
    expect(new Set(ids).size).toBe(4);
  });

  test("lists reject a bad limit or cursor with invalid_request", async () => {
    const org = await orgWithRoles(target());
    for (const query of ["limit=0", "limit=-1", "limit=abc"]) {
      const body = await expectErrorEnvelope(await api(target(), "GET", `/v1/admin/users?${query}`, { cookie: org.owner.cookie }), "invalid_request");
      expect(body.error.errors?.map((e) => e.field)).toContain("limit");
    }
    const body = await expectErrorEnvelope(await api(target(), "GET", "/v1/admin/users?cursor=%%%", { cookie: org.owner.cookie }), "invalid_request");
    expect(body.error.errors?.map((e) => e.field)).toContain("cursor");
    // A limit above the maximum is lowered, not refused.
    expect((await api(target(), "GET", "/v1/admin/users?limit=100000", { cookie: org.owner.cookie })).status).toBe(200);
  });

  test("members and guests get 403 on every admin route", async () => {
    const org = await orgWithRoles(target());
    for (const who of [org.member, org.guest]) {
      await expectErrorEnvelope(await api(target(), "GET", "/v1/admin/users", { cookie: who.cookie }), "permission_denied");
      await expectErrorEnvelope(
        await api(target(), "POST", "/v1/admin/users/invites", { cookie: who.cookie, body: { email: uniqueEmail(), displayName: "X", role: "member" } }),
        "permission_denied",
      );
      await expectErrorEnvelope(await api(target(), "POST", `/v1/admin/users/${org.admin.userId}/deactivate`, { cookie: who.cookie }), "permission_denied");
    }
  });

  test("2: an admin invites a member; the user is invited, the link is not in the response, and the invite is audited", async () => {
    const org = await orgWithRoles(target());
    const email = uniqueEmail();
    const res = await api(target(), "POST", "/v1/admin/users/invites", { cookie: org.admin.cookie, body: { email, displayName: "New Person", role: "member" } });
    const text = await res.text();
    expect(res.status, text).toBe(201);
    expect(text).not.toContain("/invite/");
    const user = JSON.parse(text) as AdminUser;
    expect(user.email).toBe(email);
    expect(user.status).toBe("invited");
    expect(user.role).toBe("member");
    expect(user.managerId).toBeNull();
    expect(await auditActions(target(), org.orgId)).toContain("member.invited");
  });

  test("3: an admin may invite admin, member and guest but not owner; an owner may invite an owner", async () => {
    const org = await orgWithRoles(target());
    for (const role of ["admin", "member", "guest"]) {
      const res = await api(target(), "POST", "/v1/admin/users/invites", { cookie: org.admin.cookie, body: { email: uniqueEmail(), displayName: "P", role } });
      expect(res.status).toBe(201);
    }
    await expectErrorEnvelope(
      await api(target(), "POST", "/v1/admin/users/invites", { cookie: org.admin.cookie, body: { email: uniqueEmail(), displayName: "P", role: "owner" } }),
      "permission_denied",
    );
    const res = await api(target(), "POST", "/v1/admin/users/invites", { cookie: org.owner.cookie, body: { email: uniqueEmail(), displayName: "P", role: "owner" } });
    expect(res.status).toBe(201);
  });

  test("4: an address any user already has is 409; bad input is 400 on the field", async () => {
    const org = await orgWithRoles(target());
    const elsewhere = await target().fixtures.createUser();
    await expectErrorEnvelope(
      await api(target(), "POST", "/v1/admin/users/invites", {
        cookie: org.owner.cookie,
        body: { email: `  ${elsewhere.email.toUpperCase()} `, displayName: "Dup", role: "member" },
      }),
      "conflict",
    );
    const bad = await expectErrorEnvelope(
      await api(target(), "POST", "/v1/admin/users/invites", { cookie: org.owner.cookie, body: { email: "not-an-email", displayName: "X", role: "member" } }),
      "invalid_request",
    );
    expect(bad.error.errors?.map((e) => e.field)).toContain("/email");
    const name = await expectErrorEnvelope(
      await api(target(), "POST", "/v1/admin/users/invites", { cookie: org.owner.cookie, body: { email: uniqueEmail(), displayName: "   ", role: "member" } }),
      "invalid_request",
    );
    expect(name.error.errors?.map((e) => e.field)).toContain("/displayName");
    await expectErrorEnvelope(
      await api(target(), "POST", "/v1/admin/users/invites", { cookie: org.owner.cookie, body: { email: uniqueEmail(), displayName: "X", role: "root" } }),
      "invalid_request",
    );
    await expectErrorEnvelope(
      await api(target(), "POST", "/v1/admin/users/invites", { cookie: org.owner.cookie, body: { email: uniqueEmail(), displayName: "X", role: "member", extra: 1 } }),
      "invalid_request",
    );
  });

  test("5, 9: deactivation answers the user, kills the session, blocks sign-in, and reactivation restores sign-in", async () => {
    const org = await orgWithRoles(target());
    const before = await api(target(), "GET", "/v1/auth/me", { cookie: org.member.cookie });
    expect(before.status).toBe(200);

    const res = await api(target(), "POST", `/v1/admin/users/${org.member.userId}/deactivate`, { cookie: org.admin.cookie });
    const user = await json<AdminUser>(res, 200);
    expect(user.status).toBe("deactivated");

    await expectErrorEnvelope(await api(target(), "GET", "/v1/auth/me", { cookie: org.member.cookie }), "unauthenticated");
    await expectErrorEnvelope(
      await api(target(), "POST", "/v1/auth/login", { body: { email: org.member.email, password: PASSWORD } }),
      "unauthenticated",
    );
    const actions = await auditActions(target(), org.orgId);
    expect(actions).toContain("member.deactivated");

    const back = await api(target(), "POST", `/v1/admin/users/${org.member.userId}/reactivate`, { cookie: org.admin.cookie });
    expect((await json<AdminUser>(back, 200)).status).toBe("active");
    expect(await auditActions(target(), org.orgId)).toContain("member.reactivated");
    const cookie = await signIn(target(), org.member.email);
    expect((await api(target(), "GET", "/v1/auth/me", { cookie })).status).toBe(200);
  });

  test("9: a deactivated invitee cannot accept their invite", async () => {
    const org = await orgWithRoles(target());
    const email = uniqueEmail();
    const invited = await json<AdminUser>(
      await api(target(), "POST", "/v1/admin/users/invites", { cookie: org.owner.cookie, body: { email, displayName: "Later", role: "member" } }),
      201,
    );
    // The link only reaches the server log, so the test replaces the token with one it knows.
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    await target().fixtures.setAuthToken(invited.id, "invite", token);
    await json(await api(target(), "POST", `/v1/admin/users/${invited.id}/deactivate`, { cookie: org.owner.cookie }), 200);
    const res = await api(target(), "POST", "/v1/auth/invites/accept", { body: { token, password: PASSWORD } });
    await expectErrorEnvelope(res, "invalid_request");
  });

  test("9: a reset link issued before deactivation stops working", async () => {
    const org = await orgWithRoles(target());
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    await target().fixtures.setAuthToken(org.member.userId, "password_reset", token);
    await json(await api(target(), "POST", `/v1/admin/users/${org.member.userId}/deactivate`, { cookie: org.owner.cookie }), 200);
    const res = await api(target(), "POST", "/v1/auth/password-resets/confirm", { body: { token, password: "another long password" } });
    await expectErrorEnvelope(res, "invalid_request");
  });

  test("6: nobody targets themselves; an admin cannot target an owner or an admin; an owner can", async () => {
    const org = await orgWithRoles(target());
    const otherAdmin = await person(target(), "admin", org.orgId);
    await expectErrorEnvelope(await api(target(), "POST", `/v1/admin/users/${org.admin.userId}/deactivate`, { cookie: org.admin.cookie }), "conflict");
    await expectErrorEnvelope(await api(target(), "POST", `/v1/admin/users/${org.owner.userId}/deactivate`, { cookie: org.owner.cookie }), "conflict");
    await expectErrorEnvelope(await api(target(), "POST", `/v1/admin/users/${org.owner.userId}/deactivate`, { cookie: org.admin.cookie }), "permission_denied");
    await expectErrorEnvelope(await api(target(), "POST", `/v1/admin/users/${otherAdmin.userId}/deactivate`, { cookie: org.admin.cookie }), "permission_denied");
    expect((await api(target(), "POST", `/v1/admin/users/${otherAdmin.userId}/deactivate`, { cookie: org.owner.cookie })).status).toBe(200);
    expect((await api(target(), "POST", `/v1/admin/users/${org.guest.userId}/deactivate`, { cookie: org.admin.cookie })).status).toBe(200);
  });

  test("6: a sole active owner can deactivate an invited owner and another owner, but never themselves", async () => {
    const orgId = await target().fixtures.createOrg();
    const a = await person(target(), "owner", orgId);
    const b = await person(target(), "owner", orgId);
    const pending = await invitedPerson(target(), orgId, "owner");
    expect((await api(target(), "POST", `/v1/admin/users/${pending.userId}/deactivate`, { cookie: a.cookie })).status).toBe(200);
    expect((await api(target(), "POST", `/v1/admin/users/${b.userId}/deactivate`, { cookie: a.cookie })).status).toBe(200);
    await expectErrorEnvelope(await api(target(), "POST", `/v1/admin/users/${a.userId}/deactivate`, { cookie: a.cookie }), "conflict");
    // b's session died with the membership.
    await expectErrorEnvelope(await api(target(), "POST", `/v1/admin/users/${a.userId}/deactivate`, { cookie: b.cookie }), "unauthenticated");
  });

  test("6: two owners deactivating each other at once leave one active owner", async () => {
    const orgId = await target().fixtures.createOrg();
    const a = await person(target(), "owner", orgId);
    const b = await person(target(), "owner", orgId);
    const [ra, rb] = await Promise.all([
      api(target(), "POST", `/v1/admin/users/${b.userId}/deactivate`, { cookie: a.cookie }),
      api(target(), "POST", `/v1/admin/users/${a.userId}/deactivate`, { cookie: b.cookie }),
    ]);
    const statuses = [ra.status, rb.status].sort((x, y) => x - y);
    // One wins; the other is refused as the last owner (409) or because its caller is now gone (401).
    expect(statuses[0]).toBe(200);
    expect([401, 409]).toContain(statuses[1]);
  });

  test("6, 11: deactivating an owner while their manager changes never fails with a server error", async () => {
    // Owners are made in this order so the owner lock walks a and c before b. Setting b's manager
    // to a or c checks the foreign key on that owner's row while the deactivation holds the lock.
    const orgId = await target().fixtures.createOrg();
    const a = await person(target(), "owner", orgId);
    const c = await person(target(), "owner", orgId);
    const b = await person(target(), "owner", orgId);
    for (let round = 0; round < 12; round += 1) {
      const managerId = round % 2 === 0 ? a.userId : c.userId;
      const [off, patched] = await Promise.all([
        api(target(), "POST", `/v1/admin/users/${b.userId}/deactivate`, { cookie: c.cookie }),
        api(target(), "PATCH", `/v1/admin/users/${b.userId}`, { cookie: c.cookie, body: { managerId } }),
      ]);
      expect(off.status).toBe(200);
      // The change lands before the deactivation (200) or finds the member deactivated (409).
      expect([200, 409]).toContain(patched.status);
      expect((await api(target(), "POST", `/v1/admin/users/${b.userId}/reactivate`, { cookie: c.cookie })).status).toBe(200);
    }
  });

  test("7, 8: repeat deactivation and reactivation of an active member are 409; other-org and unknown ids are 404", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    expect((await api(target(), "POST", `/v1/admin/users/${org.member.userId}/deactivate`, { cookie: org.owner.cookie })).status).toBe(200);
    await expectErrorEnvelope(await api(target(), "POST", `/v1/admin/users/${org.member.userId}/deactivate`, { cookie: org.owner.cookie }), "conflict");
    await expectErrorEnvelope(await api(target(), "POST", `/v1/admin/users/${org.guest.userId}/reactivate`, { cookie: org.owner.cookie }), "conflict");
    for (const id of [other.member.userId, Bun.randomUUIDv7()]) {
      for (const action of ["deactivate", "reactivate", "password-reset"]) {
        await expectErrorEnvelope(await api(target(), "POST", `/v1/admin/users/${id}/${action}`, { cookie: org.owner.cookie }), "not_found");
      }
      await expectErrorEnvelope(await api(target(), "PATCH", `/v1/admin/users/${id}`, { cookie: org.owner.cookie, body: { managerId: null } }), "not_found");
    }
    // The other org's member was never touched.
    expect((await api(target(), "GET", "/v1/auth/me", { cookie: other.member.cookie })).status).toBe(200);
  });

  test("10: an admin issues a password reset for a member; 204 and audited", async () => {
    const org = await orgWithRoles(target());
    const res = await api(target(), "POST", `/v1/admin/users/${org.member.userId}/password-reset`, { cookie: org.admin.cookie });
    expect(res.status).toBe(204);
    expect(await auditActions(target(), org.orgId)).toContain("member.password_reset_issued");
  });

  test("10: reset rules: self 409, admin on owner 403, invited 404, deactivated 404, another org's member 403", async () => {
    const org = await orgWithRoles(target());
    await expectErrorEnvelope(await api(target(), "POST", `/v1/admin/users/${org.admin.userId}/password-reset`, { cookie: org.admin.cookie }), "conflict");
    await expectErrorEnvelope(await api(target(), "POST", `/v1/admin/users/${org.owner.userId}/password-reset`, { cookie: org.admin.cookie }), "permission_denied");
    const invited = await invitedPerson(target(), org.orgId);
    await expectErrorEnvelope(await api(target(), "POST", `/v1/admin/users/${invited.userId}/password-reset`, { cookie: org.owner.cookie }), "not_found");
    await json(await api(target(), "POST", `/v1/admin/users/${org.guest.userId}/deactivate`, { cookie: org.owner.cookie }), 200);
    await expectErrorEnvelope(await api(target(), "POST", `/v1/admin/users/${org.guest.userId}/password-reset`, { cookie: org.owner.cookie }), "not_found");

    // A person who also belongs to another org: an admin of one org never sets a password that opens the other.
    const twoOrgs = await target().fixtures.createUser({ orgId: org.orgId, role: "member" });
    const elsewhere = await target().fixtures.createOrg();
    await target().fixtures.addMembership(elsewhere, twoOrgs.userId, "member");
    await expectErrorEnvelope(await api(target(), "POST", `/v1/admin/users/${twoOrgs.userId}/password-reset`, { cookie: org.owner.cookie }), "permission_denied");
  });

  test("11: an admin sets and clears a reporting line; it shows in the directory", async () => {
    const org = await orgWithRoles(target());
    const res = await api(target(), "PATCH", `/v1/admin/users/${org.member.userId}`, { cookie: org.admin.cookie, body: { managerId: org.owner.userId } });
    expect((await json<AdminUser>(res, 200)).managerId).toBe(org.owner.userId);
    const entry = await json<DirectoryEntry>(await api(target(), "GET", `/v1/contacts/directory/${org.member.userId}`, { cookie: org.member.cookie }), 200);
    expect(entry.managerId).toBe(org.owner.userId);
    expect(await auditActions(target(), org.orgId)).toContain("member.manager_changed");
    const cleared = await api(target(), "PATCH", `/v1/admin/users/${org.member.userId}`, { cookie: org.admin.cookie, body: { managerId: null } });
    expect((await json<AdminUser>(cleared, 200)).managerId).toBeNull();
  });

  test("11: managerId is required; guests, self, other-org, deactivated and cycles are refused", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const fieldOf = async (res: Response) => (await expectErrorEnvelope(res, "invalid_request")).error.errors?.map((e) => e.field) ?? [];
    const patch = (id: string, body: unknown) => api(target(), "PATCH", `/v1/admin/users/${id}`, { cookie: org.owner.cookie, body });

    expect(await fieldOf(await patch(org.member.userId, {}))).toContain("/managerId");
    expect(await fieldOf(await patch(org.member.userId, { managerId: org.guest.userId }))).toContain("/managerId");
    expect(await fieldOf(await patch(org.guest.userId, { managerId: org.owner.userId }))).toContain("/managerId");
    expect(await fieldOf(await patch(org.member.userId, { managerId: org.member.userId }))).toContain("/managerId");
    expect(await fieldOf(await patch(org.member.userId, { managerId: other.owner.userId }))).toContain("/managerId");

    // A -> B, B -> C, then C -> A is a cycle.
    expect((await patch(org.member.userId, { managerId: org.admin.userId })).status).toBe(200);
    expect((await patch(org.admin.userId, { managerId: org.owner.userId })).status).toBe(200);
    expect(await fieldOf(await patch(org.owner.userId, { managerId: org.member.userId }))).toContain("/managerId");

    // A deactivated manager stays in the walk, so reactivating cannot reveal a cycle.
    await json(await api(target(), "POST", `/v1/admin/users/${org.admin.userId}/deactivate`, { cookie: org.owner.cookie }), 200);
    expect(await fieldOf(await patch(org.owner.userId, { managerId: org.member.userId }))).toContain("/managerId");
    // A deactivated target is 409.
    await expectErrorEnvelope(await patch(org.admin.userId, { managerId: null }), "conflict");
  });

  test("11: two crossing manager changes at once never both succeed", async () => {
    const org = await orgWithRoles(target());
    const patch = (id: string, managerId: string) =>
      api(target(), "PATCH", `/v1/admin/users/${id}`, { cookie: org.owner.cookie, body: { managerId } });
    const [one, two] = await Promise.all([patch(org.member.userId, org.admin.userId), patch(org.admin.userId, org.member.userId)]);
    expect([one.status, two.status].sort()).toEqual([200, 400]);
  });

  test("21: the directory lists active members of the caller's org only", async () => {
    const org = await orgWithRoles(target());
    const invited = await invitedPerson(target(), org.orgId);
    const gone = await person(target(), "member", org.orgId);
    await json(await api(target(), "POST", `/v1/admin/users/${gone.userId}/deactivate`, { cookie: org.owner.cookie }), 200);
    const other = await orgWithRoles(target());
    const rows = await allPages<DirectoryEntry>(target(), org.member.cookie, "/v1/contacts/directory");
    const ids = rows.map((r) => r.id).sort();
    expect(ids).toEqual([org.owner.userId, org.admin.userId, org.member.userId, org.guest.userId].sort());
    expect(ids).not.toContain(invited.userId);
    expect(ids).not.toContain(other.member.userId);
    for (const r of rows) {
      // W2-7 added departmentId, jobTitle, timeZone and workingHours (directory-profile.contract.test.ts).
      expect(Object.keys(r).sort()).toEqual(["departmentId", "displayName", "email", "id", "jobTitle", "managerId", "role", "teamIds", "timeZone", "workingHours"]);
      expectCamelCaseKeys(r);
    }
    await expectErrorEnvelope(await api(target(), "GET", `/v1/contacts/directory/${gone.userId}`, { cookie: org.member.cookie }), "not_found");
    await expectErrorEnvelope(await api(target(), "GET", `/v1/contacts/directory/${other.member.userId}`, { cookie: org.member.cookie }), "not_found");
  });

  test("22, 23: a guest sees only themselves in the directory", async () => {
    const org = await orgWithRoles(target());
    // A second guest on the same mail domain is not shown either: no domain grouping.
    const sameDomain = await target().fixtures.createUser({ orgId: org.orgId, role: "guest" });
    await target().fixtures.setMembership(org.orgId, org.guest.userId, { managerId: org.owner.userId });
    const rows = await allPages<DirectoryEntry>(target(), org.guest.cookie, "/v1/contacts/directory");
    expect(rows.map((r) => r.id)).toEqual([org.guest.userId]);
    expect(rows[0].managerId).toBeNull();
    expect(rows[0].teamIds).toEqual([]);
    for (const id of [org.owner.userId, org.member.userId, sameDomain.userId]) {
      await expectErrorEnvelope(await api(target(), "GET", `/v1/contacts/directory/${id}`, { cookie: org.guest.cookie }), "not_found");
    }
    expect((await api(target(), "GET", `/v1/contacts/directory/${org.guest.userId}`, { cookie: org.guest.cookie })).status).toBe(200);
  });

  test("39: capabilities name admin, chat, contacts and notifications on both targets, the office exports on the server only", async () => {
    const org = await orgWithRoles(target());
    const me = await json<{ capabilities: string[] }>(await api(target(), "GET", "/v1/auth/me", { cookie: org.member.cookie }), 200);
    // The server serves chat since W1-7; the demo transport since W1-9. Notifications since W2-2.
    // W2-7 added the department tree and user groups, in Contacts and as Admin tabs.
    // W2-11 added the Admin Chats tab (chat-w2-dissolve-admin.contract.test.ts).
    // W3-5 added meetings, listed only with a media plane; scripts/contract.sh runs the noop one.
    // calendar.settings: settings, holidays and rooms (calendar.contract.test.ts).
    // W3-6 added meetings.host (lobby and host controls), listed exactly when meetings is.
    // calendar.events: events, bookings and free/busy (calendar-events*.contract.test.ts).
    // W3-7 added calls (calls.contract.test.ts), listed exactly when meetings is.
    // calendar.recurrence: recurring events (calendar-recurrence.contract.test.ts).
    // calendar.rsvp and calendar.notifications: calendar-rsvp and calendar-notifications contract tests.
    // docs.comments: comment threads and mentions on a document (doc-comments*.contract.test.ts).
    // slides.comments: comment threads on a slide or an object of a deck (slide-comments*.contract.test.ts).
    // docs.versions: the version history of a document (crdt-version*.contract.test.ts).
    // drive.versions: the version history of a Drive file (workspace-file-version*.contract.test.ts).
    // office.import is on neither: the kinds an import makes are closed (workspace-closed-kinds.contract.test.ts).
    // docs.export: on the server only, the demo builds no Word file (doc-docx-export.contract.test.ts).
    expect([...me.capabilities].sort()).toEqual(["admin", "admin.chats", "admin.departments", "admin.groups", "approvals", "calendar.events", "calendar.notifications", "calendar.recurrence", "calendar.rsvp", "calendar.settings", "calls", "chat", "contacts", "contacts.departments", "contacts.groups", "docs.comments", "docs.versions", "drive.versions", "meetings", "meetings.host", "meetings.recording", "notifications", "slides.comments", "tasks", "workspace", ...(target().name === "server" ? ["docs.export", "sheets.export"] : [])].sort());
  });
});
