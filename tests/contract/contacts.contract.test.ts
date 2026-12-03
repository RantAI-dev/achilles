// Contract for W1-4 external contacts: request by email, accept, block, remove, between members of
// different orgs. A requester never learns whether an address exists, is eligible, or has blocked
// them; guests get none of it. Written by the lead before the build; do not edit to make them pass.
// Behaviour numbers refer to the W1-4 plan.
import { expect, setDefaultTimeout, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import { createOrg, createUser, exec, uniqueEmail } from "./fixtures.ts";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { allPages, api, auditActions, deactivateInDb, invitedPerson, json, person, type Person } from "./org-fixtures.ts";

interface ExternalContact {
  id: string;
  direction: "incoming" | "outgoing";
  status: "pending" | "accepted" | "blocked";
  email: string;
  contact: { userId: string; displayName: string; email: string; organizationName: string } | null;
  createdAt: string;
  updatedAt: string;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const PATH = "/v1/contacts/external";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

describeContract("contacts", (target) => {
  const request = (from: Person, email: string) => api(target(), "POST", PATH, { cookie: from.cookie, body: { email } });
  const rows = (who: Person, query = "") => allPages<ExternalContact>(target(), who.cookie, `${PATH}${query}`);
  const pair = async (): Promise<[Person, Person]> => [await person(target(), "member"), await person(target(), "member")];
  const rowCount = async (userId: string): Promise<number> => {
    const { SQL } = await import("bun");
    const db = new SQL(process.env.TEST_DATABASE_URL ?? "");
    try {
      const [row] = (await db.unsafe("SELECT count(*)::int AS n FROM contact_connections WHERE user_id = $1", [userId])) as { n: number }[];
      return row.n;
    } finally {
      await db.close();
    }
  };

  test("openapi.json documents the external contact paths", () => {
    expect(Object.keys(openapi.paths)).toEqual(
      expect.arrayContaining([PATH, `${PATH}/{id}`, `${PATH}/{id}/accept`, `${PATH}/{id}/block`]),
    );
  });

  test("24, 28: a request answers 202 with an outgoing pending row and no identity; the recipient sees who asked", async () => {
    const [a, b] = await pair();
    const res = await request(a, `  ${b.email.toUpperCase()} `);
    const row = await json<ExternalContact>(res, 202);
    expect(Object.keys(row).sort()).toEqual(["contact", "createdAt", "direction", "email", "id", "status", "updatedAt"]);
    expect(row).toMatchObject({ direction: "outgoing", status: "pending", email: b.email.toUpperCase(), contact: null });
    expect(row.createdAt).toMatch(ISO);
    expectCamelCaseKeys(row);

    const incoming = await rows(b);
    expect(incoming.length).toBe(1);
    expect(incoming[0]).toMatchObject({ direction: "incoming", status: "pending", email: a.email });
    expect(incoming[0].contact?.userId).toBe(a.userId);
    expect(incoming[0].contact?.email).toBe(a.email);
    expect(typeof incoming[0].contact?.organizationName).toBe("string");
    expect(await auditActions(a.orgId)).toContain("contact.requested");
    expect(await auditActions(b.orgId)).not.toContain("contact.requested");
  });

  test("24, 28: unknown, invited, deactivated and guest addresses look exactly like a real request", async () => {
    const [a, real] = await pair();
    const otherOrg = await createOrg();
    const invited = await invitedPerson(otherOrg);
    const deactivated = await createUser({ orgId: otherOrg });
    await deactivateInDb(otherOrg, deactivated.userId);
    const guest = await createUser({ orgId: otherOrg, role: "guest" });
    const shape = (row: ExternalContact) => ({ direction: row.direction, status: row.status, contact: row.contact, keys: Object.keys(row).sort() });

    const expected = shape(await json<ExternalContact>(await request(a, real.email), 202));
    for (const email of [uniqueEmail(), invited.email, deactivated.email, guest.email]) {
      const res = await request(a, email);
      expect(shape(await json<ExternalContact>(res, 202))).toEqual(expected);
    }
    for (const userId of [invited.userId, deactivated.userId, guest.userId]) expect(await rowCount(userId)).toBe(0);
    const outgoing = await rows(a, "?direction=outgoing");
    expect(outgoing.length).toBe(5);
    expect(outgoing.every((row) => row.contact === null && row.status === "pending")).toBe(true);
  });

  test("25: a bad address or your own is 400 at /email; an active colleague is 409; an invited colleague is 202", async () => {
    const a = await person(target(), "member");
    const colleague = await person(target(), "member", a.orgId);
    const invitedColleague = await invitedPerson(a.orgId);
    for (const email of ["nope", a.email]) {
      const body = await expectErrorEnvelope(await request(a, email), "invalid_request");
      expect(body.error.errors?.map((e) => e.field)).toContain("/email");
    }
    await expectErrorEnvelope(await request(a, colleague.email), "conflict");
    expect((await request(a, invitedColleague.email)).status).toBe(202);
  });

  test("26: repeating a request is idempotent; requesting back accepts", async () => {
    const [a, b] = await pair();
    const first = await json<ExternalContact>(await request(a, b.email), 202);
    const again = await json<ExternalContact>(await request(a, b.email), 202);
    expect(again.id).toBe(first.id);
    const before = (await auditActions(a.orgId)).filter((x) => x === "contact.requested").length;
    expect(before).toBe(1);

    const back = await json<ExternalContact>(await request(b, a.email), 200);
    expect(back).toMatchObject({ status: "accepted" });
    expect(back.contact?.userId).toBe(a.userId);
    const aSide = await rows(a);
    expect(aSide.length).toBe(1);
    expect(aSide[0].status).toBe("accepted");
    expect(aSide[0].contact?.userId).toBe(b.userId);
    // Accepted is a state, not a fresh request.
    await expectErrorEnvelope(await request(a, b.email), "conflict");
    expect(await auditActions(b.orgId)).toContain("contact.accepted");
  });

  test("27: the 101st outgoing pending request is 409", async () => {
    const a = await person(target(), "member");
    for (let i = 0; i < 100; i++) {
      const email = uniqueEmail();
      await exec(
        `INSERT INTO contact_connections (id, org_id, user_id, contact_email, contact_email_normalized, direction, status)
         VALUES ($1, $2, $3, $4, $4, 'outgoing', 'pending')`,
        Bun.randomUUIDv7(),
        a.orgId,
        a.userId,
        email,
      );
    }
    await expectErrorEnvelope(await request(a, uniqueEmail()), "conflict");
  });

  test("30: a shadow row the recipient holds is replaced by a real incoming request, not accepted", async () => {
    const [a, b] = await pair();
    await deactivateInDb(a.orgId, a.userId);
    // b asks while a is deactivated: b holds a shadow row for a's address.
    expect((await request(b, a.email)).status).toBe(202);
    await exec("UPDATE org_members SET deactivated_at = NULL WHERE org_id = $1 AND user_id = $2", a.orgId, a.userId);
    const { signIn } = await import("./org-fixtures.ts");
    const aCookie = await signIn(target(), a.email);
    const res = await api(target(), "POST", PATH, { cookie: aCookie, body: { email: b.email } });
    expect(res.status).toBe(202);
    const bRows = await rows(b);
    expect(bRows.length).toBe(1);
    expect(bRows[0]).toMatchObject({ direction: "incoming", status: "pending" });
  });

  test("31: only the recipient accepts; both sides then see each other", async () => {
    const [a, b] = await pair();
    const outgoing = await json<ExternalContact>(await request(a, b.email), 202);
    await expectErrorEnvelope(await api(target(), "POST", `${PATH}/${outgoing.id}/accept`, { cookie: a.cookie }), "conflict");
    const [incoming] = await rows(b);
    const accepted = await json<ExternalContact>(await api(target(), "POST", `${PATH}/${incoming.id}/accept`, { cookie: b.cookie }), 200);
    expect(accepted.status).toBe("accepted");
    await expectErrorEnvelope(await api(target(), "POST", `${PATH}/${incoming.id}/accept`, { cookie: b.cookie }), "conflict");
    const [aRow] = await rows(a, "?status=accepted");
    expect(aRow.contact?.userId).toBe(b.userId);
    expect(aRow.contact?.email).toBe(b.email);
  });

  test("31: accepting a request from someone deactivated since is 409 and changes nothing", async () => {
    const [a, b] = await pair();
    await request(a, b.email);
    await deactivateInDb(a.orgId, a.userId);
    const [incoming] = await rows(b);
    await expectErrorEnvelope(await api(target(), "POST", `${PATH}/${incoming.id}/accept`, { cookie: b.cookie }), "conflict");
    expect((await rows(b))[0].status).toBe("pending");
  });

  test("32, 34: blocking hides the blocker; a blocked person's new request goes nowhere", async () => {
    const [a, b] = await pair();
    const outgoing = await json<ExternalContact>(await request(a, b.email), 202);
    await expectErrorEnvelope(await api(target(), "POST", `${PATH}/${outgoing.id}/block`, { cookie: a.cookie }), "conflict");
    const [incoming] = await rows(b);
    const blocked = await json<ExternalContact>(await api(target(), "POST", `${PATH}/${incoming.id}/block`, { cookie: b.cookie }), 200);
    expect(blocked.status).toBe("blocked");
    expect(blocked.contact?.userId).toBe(a.userId);
    await expectErrorEnvelope(await api(target(), "POST", `${PATH}/${incoming.id}/block`, { cookie: b.cookie }), "conflict");
    // a's row is gone, exactly as after a decline.
    expect(await rows(a)).toEqual([]);
    const retry = await json<ExternalContact>(await request(a, b.email), 202);
    expect(retry.contact).toBeNull();
    const bRows = await rows(b);
    expect(bRows.map((r) => r.status)).toEqual(["blocked"]);
    expect(await auditActions(b.orgId)).toContain("contact.blocked");
  });

  test("32: blocking an accepted contact removes it from the other side", async () => {
    const [a, b] = await pair();
    await request(a, b.email);
    await request(b, a.email);
    const [aRow] = await rows(a);
    expect(aRow.direction).toBe("outgoing");
    expect((await api(target(), "POST", `${PATH}/${aRow.id}/block`, { cookie: a.cookie })).status).toBe(200);
    expect(await rows(b)).toEqual([]);
  });

  test("33: delete cancels, declines, removes or unblocks", async () => {
    const [a, b] = await pair();
    // Cancel: the recipient's incoming row goes too.
    const out = await json<ExternalContact>(await request(a, b.email), 202);
    expect((await api(target(), "DELETE", `${PATH}/${out.id}`, { cookie: a.cookie })).status).toBe(204);
    expect(await rows(b)).toEqual([]);
    // Decline.
    await request(a, b.email);
    const [inc] = await rows(b);
    expect((await api(target(), "DELETE", `${PATH}/${inc.id}`, { cookie: b.cookie })).status).toBe(204);
    expect(await rows(a)).toEqual([]);
    // Remove an accepted contact.
    await request(a, b.email);
    await request(b, a.email);
    const [acc] = await rows(a);
    expect((await api(target(), "DELETE", `${PATH}/${acc.id}`, { cookie: a.cookie })).status).toBe(204);
    expect(await rows(b)).toEqual([]);
    // Unblock creates nothing on the other side.
    await request(a, b.email);
    const [inc2] = await rows(b);
    await api(target(), "POST", `${PATH}/${inc2.id}/block`, { cookie: b.cookie });
    expect((await api(target(), "DELETE", `${PATH}/${inc2.id}`, { cookie: b.cookie })).status).toBe(204);
    expect(await rows(a)).toEqual([]);
    expect(await rows(b)).toEqual([]);
    expect(await auditActions(a.orgId)).toContain("contact.removed");
  });

  test("34: another person's row is 404, in the same org or another", async () => {
    const [a, b] = await pair();
    const colleague = await person(target(), "member", a.orgId);
    const out = await json<ExternalContact>(await request(a, b.email), 202);
    for (const who of [colleague, b]) {
      await expectErrorEnvelope(await api(target(), "DELETE", `${PATH}/${out.id}`, { cookie: who.cookie }), "not_found");
      await expectErrorEnvelope(await api(target(), "POST", `${PATH}/${out.id}/accept`, { cookie: who.cookie }), "not_found");
      await expectErrorEnvelope(await api(target(), "POST", `${PATH}/${out.id}/block`, { cookie: who.cookie }), "not_found");
    }
    await expectErrorEnvelope(await api(target(), "DELETE", `${PATH}/${Bun.randomUUIDv7()}`, { cookie: a.cookie }), "not_found");
  });

  test("35: the list filters by status and direction; a bad value is 400", async () => {
    const [a, b] = await pair();
    const c = await person(target(), "member");
    await request(a, b.email);
    await request(c, a.email);
    expect((await rows(a, "?direction=outgoing")).length).toBe(1);
    expect((await rows(a, "?direction=incoming")).length).toBe(1);
    expect((await rows(a, "?status=accepted")).length).toBe(0);
    for (const query of ["?status=friends", "?direction=sideways"]) {
      await expectErrorEnvelope(await api(target(), "GET", `${PATH}${query}`, { cookie: a.cookie }), "invalid_request");
    }
  });

  test("a guest gets 403 on every external contact route and is never a recipient", async () => {
    const guest = await person(target(), "guest");
    const member = await person(target(), "member");
    await expectErrorEnvelope(await api(target(), "GET", PATH, { cookie: guest.cookie }), "permission_denied");
    await expectErrorEnvelope(await request(guest, member.email), "permission_denied");
    const id = Bun.randomUUIDv7();
    for (const [method, path] of [
      ["POST", `${PATH}/${id}/accept`],
      ["POST", `${PATH}/${id}/block`],
      ["DELETE", `${PATH}/${id}`],
    ]) {
      await expectErrorEnvelope(await api(target(), method, path, { cookie: guest.cookie }), "permission_denied");
    }
    expect((await request(member, guest.email)).status).toBe(202);
    expect(await rowCount(guest.userId)).toBe(0);
  });

  test("two people requesting each other at once end connected, with no server error", async () => {
    const [a, b] = await pair();
    const [ra, rb] = await Promise.all([request(a, b.email), request(b, a.email)]);
    expect([ra.status, rb.status].sort()).toEqual([200, 202]);
    expect((await rows(a)).map((r) => r.status)).toEqual(["accepted"]);
    expect((await rows(b)).map((r) => r.status)).toEqual(["accepted"]);
  });
});
