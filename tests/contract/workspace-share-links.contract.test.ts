// Contract for the W4-2b share links (PR C): create, list, change and revoke on one asset, the open
// route, their statuses and error codes, and the camelCase shapes. Numbers in the test names refer
// to Behaviour 15 to 19 of the W4-2b plan. Written by the test worker before the build; do not edit
// to make them pass. Server target only.
import { expect, setDefaultTimeout, test } from "bun:test";

import type { ErrorEnvelope } from "./harness.ts";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { api, deactivateInDb, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { type Asset, setShareLinkExpiresAt, syncOrgTuples, trashAsset } from "./workspace-fixtures.ts";

const ASSETS = "/v1/workspace/assets";
const OPEN = "/v1/workspace/share-links/open";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

type LinkRole = "viewer" | "commenter" | "editor";
type LinkStatus = "live" | "expired" | "revoked" | "creator_inactive";

/** The create response: the one place a token is shown. */
interface CreatedLink {
  id: string;
  token: string;
  url: string;
  role: LinkRole;
  audience: "members" | "members_and_guests";
  expiresAt: string | null;
  createdBy: string;
  createdAt: string;
}

interface LinkRow {
  id: string;
  role: LinkRole;
  audience: "members" | "members_and_guests";
  expiresAt: string | null;
  status: LinkStatus;
  createdBy: string;
  createdAt: string;
}

interface LinkList {
  data: LinkRow[];
  nextCursor: string | null;
}

interface OpenedLink {
  asset: Asset;
  link: { id: string; role: LinkRole; expiresAt: string | null };
}

const DAY_MS = 86_400_000;

/** The field pointers of a 400 invalid_request, such as "/expiresAt". */
function fieldsOf(envelope: ErrorEnvelope): string[] {
  return (envelope.error.errors ?? []).map((error) => error.field);
}

function linksPath(assetId: string, rest = ""): string {
  return `${ASSETS}/${assetId}/share-links${rest}`;
}

describeContract("workspace-share-links", (target) => {
  async function createAsset(caller: Person, title: string): Promise<Asset> {
    return json<Asset>(await api(target(), "POST", ASSETS, { cookie: caller.cookie, body: { kind: "base", title } }), 201);
  }

  /** Creates one link as `caller` and returns the raw response. */
  function postLink(caller: Person, assetId: string, body: Record<string, unknown>): Promise<Response> {
    return api(target(), "POST", linksPath(assetId), { cookie: caller.cookie, body });
  }

  /** Creates one members link with `role` and returns its create response. */
  async function makeLink(caller: Person, assetId: string, role: LinkRole = "viewer"): Promise<CreatedLink> {
    return json<CreatedLink>(await postLink(caller, assetId, { role }), 201);
  }

  /** Opens a link by token as `caller`, or anonymously when `caller` is undefined. */
  function openLink(token: string, caller?: Person): Promise<Response> {
    return api(target(), "POST", OPEN, { cookie: caller?.cookie, body: { token } });
  }

  test("Behaviour 15: create is 201 with the token once, the url, camelCase keys, and members as the default audience", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");

    const created = await json<CreatedLink>(await postLink(org.owner, doc.id, { role: "viewer" }), 201);
    expect(created.token).toHaveLength(43);
    expect(created.url).toBe(`/share/${created.token}`);
    expect(created.audience).toBe("members");
    expect(created.expiresAt).toBeNull();
    expect(created.createdBy).toBe(org.owner.userId);
    expectCamelCaseKeys(created);
  });

  test("Behaviour 15: an expiry in the past or over 365 days ahead is 400 invalid_request on expiresAt; exactly 365 days is accepted", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");

    const past = new Date(Date.now() - 3_600_000).toISOString();
    const tooFar = new Date(Date.now() + 366 * DAY_MS).toISOString();
    for (const expiresAt of [past, tooFar]) {
      const envelope = await expectErrorEnvelope(await postLink(org.owner, doc.id, { role: "viewer", expiresAt }), "invalid_request");
      expect(fieldsOf(envelope)).toContain("/expiresAt");
    }

    const limit = new Date(Date.now() + 365 * DAY_MS).toISOString();
    const accepted = await json<CreatedLink>(await postLink(org.owner, doc.id, { role: "viewer", expiresAt: limit }), 201);
    expect(accepted.expiresAt).not.toBeNull();
  });

  test("Behaviour 15: an expiresAt that is not RFC 3339 with an offset is 400 invalid_request on expiresAt", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");

    // A future time with no offset is refused too: only the shape decides, not the clock.
    const withoutOffset = new Date(Date.now() + 2 * DAY_MS).toISOString().slice(0, 19);
    for (const expiresAt of ["tomorrow", withoutOffset]) {
      const envelope = await expectErrorEnvelope(await postLink(org.owner, doc.id, { role: "viewer", expiresAt }), "invalid_request");
      expect(fieldsOf(envelope)).toContain("/expiresAt");
    }
  });

  test("Behaviour 15: a guest gets 403 permission_denied on create, list and change", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const guestDoc = await createAsset(org.guest, "Guest notes");
    const doc = await createAsset(org.owner, "Q3 plan");
    const link = await makeLink(org.owner, doc.id);

    await expectErrorEnvelope(await postLink(org.guest, guestDoc.id, { role: "viewer" }), "permission_denied");
    await expectErrorEnvelope(await api(target(), "GET", linksPath(doc.id), { cookie: org.guest.cookie }), "permission_denied");
    await expectErrorEnvelope(
      await api(target(), "PATCH", linksPath(doc.id, `/${link.id}`), { cookie: org.guest.cookie, body: { role: "editor" } }),
      "permission_denied",
    );
  });

  test("Behaviour 15: the 21st live link on one asset is 409 conflict", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    for (let n = 0; n < 20; n += 1) {
      await makeLink(org.owner, doc.id);
    }

    await expectErrorEnvelope(await postLink(org.owner, doc.id, { role: "viewer" }), "conflict");
  });

  test("Behaviour 16: the list is { data, nextCursor }, carries no token, and shows each status", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    const live = await makeLink(org.owner, doc.id);
    const expired = await makeLink(org.owner, doc.id);
    const revoked = await makeLink(org.owner, doc.id);
    await setShareLinkExpiresAt(target(), expired.id, -3600);
    expect((await api(target(), "DELETE", linksPath(doc.id, `/${revoked.id}`), { cookie: org.owner.cookie })).status).toBe(204);

    const list = await json<LinkList>(await api(target(), "GET", linksPath(doc.id), { cookie: org.owner.cookie }), 200);
    expect(Object.keys(list).sort()).toEqual(["data", "nextCursor"]);
    expect(list.nextCursor).toBeNull();
    expectCamelCaseKeys(list);
    for (const row of list.data) {
      expect(row).not.toHaveProperty("token");
    }
    const statusOf = (id: string) => list.data.find((row) => row.id === id)?.status;
    expect(statusOf(live.id)).toBe("live");
    expect(statusOf(expired.id)).toBe("expired");
    expect(statusOf(revoked.id)).toBe("revoked");
  });

  test("Behaviour 16: a viewer gets 403 permission_denied on the list, and a stranger gets 404 not_found", async () => {
    const org = await orgWithRoles(target());
    const viewer = await person(target(), "member", org.orgId);
    const stranger = await person(target(), "member", org.orgId);
    await syncOrgTuples(target(), org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    expect(
      (await api(target(), "POST", `${ASSETS}/${doc.id}/grants`, { cookie: org.owner.cookie, body: { email: viewer.email, role: "viewer" } })).status,
    ).toBe(201);
    await makeLink(org.owner, doc.id);

    await expectErrorEnvelope(await api(target(), "GET", linksPath(doc.id), { cookie: viewer.cookie }), "permission_denied");
    await expectErrorEnvelope(await api(target(), "GET", linksPath(doc.id), { cookie: stranger.cookie }), "not_found");
  });

  test("Behaviour 17: PATCH needs canShare and returns 200 when it lowers the role; DELETE is 204, and a second DELETE is also 204", async () => {
    const org = await orgWithRoles(target());
    const viewer = await person(target(), "member", org.orgId);
    await syncOrgTuples(target(), org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    const link = await makeLink(org.owner, doc.id, "editor");
    expect(
      (await api(target(), "POST", `${ASSETS}/${doc.id}/grants`, { cookie: org.owner.cookie, body: { email: viewer.email, role: "viewer" } })).status,
    ).toBe(201);
    const linkPath = linksPath(doc.id, `/${link.id}`);

    await expectErrorEnvelope(
      await api(target(), "PATCH", linkPath, { cookie: viewer.cookie, body: { role: "viewer" } }),
      "permission_denied",
    );
    const lowered = await json<LinkRow>(
      await api(target(), "PATCH", linkPath, { cookie: org.owner.cookie, body: { role: "viewer" } }),
      200,
    );
    expect(lowered.role).toBe("viewer");

    expect((await api(target(), "DELETE", linkPath, { cookie: org.owner.cookie })).status).toBe(204);
    expect((await api(target(), "DELETE", linkPath, { cookie: org.owner.cookie })).status).toBe(204);
  });

  test("Behaviour 35: PATCH expiresAt null takes the end date off; absent leaves it; an expired link comes back and a revoked one stays a conflict", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    const expiring = await json<CreatedLink>(
      await postLink(org.owner, doc.id, { role: "viewer", expiresAt: new Date(Date.now() + 30 * DAY_MS).toISOString() }),
      201,
    );
    expect(expiring.expiresAt).not.toBeNull();
    const path = linksPath(doc.id, `/${expiring.id}`);

    // Absent leaves the date.
    const roleOnly = await json<LinkRow>(await api(target(), "PATCH", path, { cookie: org.owner.cookie, body: { role: "commenter" } }), 200);
    expect(roleOnly.expiresAt).toBe(expiring.expiresAt);

    // Null takes it off.
    const cleared = await json<LinkRow>(await api(target(), "PATCH", path, { cookie: org.owner.cookie, body: { expiresAt: null } }), 200);
    expect(cleared.expiresAt).toBeNull();
    expect(cleared.status).toBe("live");

    // Expire it in the database, then take the date off: the same address opens again.
    await setShareLinkExpiresAt(target(), expiring.id, -3600);
    await expectErrorEnvelope(await openLink(expiring.token, org.member), "share_link_expired");
    await api(target(), "PATCH", path, { cookie: org.owner.cookie, body: { expiresAt: null } });
    const reopened = await json<OpenedLink>(await openLink(expiring.token, org.member), 200);
    expect(reopened.link.id).toBe(expiring.id);
    expect(reopened.link.expiresAt).toBeNull();

    // A revoked link stays revoked.
    expect((await api(target(), "DELETE", path, { cookie: org.owner.cookie })).status).toBe(204);
    await expectErrorEnvelope(
      await api(target(), "PATCH", path, { cookie: org.owner.cookie, body: { expiresAt: null } }),
      "conflict",
    );

    // A guest takes no date off.
    const live = await makeLink(org.owner, doc.id, "viewer");
    await expectErrorEnvelope(
      await api(target(), "PATCH", linksPath(doc.id, `/${live.id}`), { cookie: org.guest.cookie, body: { expiresAt: null } }),
      "permission_denied",
    );

    // A trashed asset refuses the change.
    const trashedDoc = await createAsset(org.owner, "Old plan");
    const trashedLink = await json<CreatedLink>(
      await postLink(org.owner, trashedDoc.id, { role: "viewer", expiresAt: new Date(Date.now() + 30 * DAY_MS).toISOString() }),
      201,
    );
    await trashAsset(target(), trashedDoc.id);
    await expectErrorEnvelope(
      await api(target(), "PATCH", linksPath(trashedDoc.id, `/${trashedLink.id}`), { cookie: org.owner.cookie, body: { expiresAt: null } }),
      "asset_trashed",
    );
  });

  test("Behaviour 35: open by link id needs an earlier token open; both or neither is 400; a cleared link opens by id again", async () => {
    const org = await orgWithRoles(target());
    const stranger = await person(target(), "member", org.orgId);
    await syncOrgTuples(target(), org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    const link = await json<CreatedLink>(
      await postLink(org.owner, doc.id, { role: "viewer", expiresAt: new Date(Date.now() + 30 * DAY_MS).toISOString() }),
      201,
    );
    const byId = (person_: Person, body: Record<string, unknown>) =>
      api(target(), "POST", OPEN, { cookie: person_.cookie, body });

    // No use row yet for this member: a plain 404, like an unknown link.
    await expectErrorEnvelope(await byId(org.member, { linkId: link.id }), "not_found");
    // Both at once is a 400 on linkId.
    const both = await byId(org.member, { token: link.token, linkId: link.id });
    expect(both.status).toBe(400);
    expect(fieldsOf(await expectErrorEnvelope(both, "invalid_request"))).toContain("/linkId");

    await json<OpenedLink>(await openLink(link.token, org.member), 200);
    const again = await json<OpenedLink>(await byId(org.member, { linkId: link.id }), 200);
    expect(again.link.expiresAt).toBe(link.expiresAt);

    // Expired by the clock, then the date taken off: by id refuses, then opens again.
    await setShareLinkExpiresAt(target(), link.id, -3600);
    await expectErrorEnvelope(await byId(org.member, { linkId: link.id }), "share_link_expired");
    await api(target(), "PATCH", linksPath(doc.id, `/${link.id}`), { cookie: org.owner.cookie, body: { expiresAt: null } });
    const revived = await json<OpenedLink>(await byId(org.member, { linkId: link.id }), 200);
    expect(revived.link.expiresAt).toBeNull();

    // A member who never opened by token still gets the plain 404.
    await expectErrorEnvelope(await byId(stranger, { linkId: link.id }), "not_found");
  });

  test("Behaviour 18: open is 401 without a session, and with one answers the asset view and the link", async () => {
    const org = await orgWithRoles(target());
    const member = await person(target(), "member", org.orgId);
    await syncOrgTuples(target(), org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    const link = await makeLink(org.owner, doc.id, "commenter");

    await expectErrorEnvelope(await openLink(link.token), "unauthenticated");

    const opened = await json<OpenedLink>(await openLink(link.token, member), 200);
    expect(opened.asset.id).toBe(doc.id);
    expect(opened.asset.access.role).toBe("commenter");
    expect(opened.asset.access.canRename).toBe(false);
    expect(opened.asset.access.canShare).toBe(false);
    expect(opened.link.id).toBe(link.id);
    expect(opened.link.role).toBe("commenter");
    expect(Object.keys(opened.link).sort()).toEqual(["expiresAt", "id", "role"]);
    expectCamelCaseKeys(opened);
  });

  test("Behaviour 18: a link raises the role and never a can* flag: a member with no grant opens an editor link and every can* flag stays false", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    const link = await makeLink(org.owner, doc.id, "editor");

    const opened = await json<OpenedLink>(await openLink(link.token, org.member), 200);
    expect(opened.asset.access.role).toBe("editor");
    expect(opened.asset.access.canRename).toBe(false);
    expect(opened.asset.access.canMove).toBe(false);
    expect(opened.asset.access.canShare).toBe(false);
    expect(opened.asset.access.canDuplicate).toBe(false);
  });

  test("Behaviour 19: an unknown token, another org's member, and a guest on a members link all get 404 not_found", async () => {
    const org = await orgWithRoles(target());
    const outsider = await person(target(), "member");
    await syncOrgTuples(target(), org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    const members = await makeLink(org.owner, doc.id);

    await expectErrorEnvelope(await openLink("A".repeat(43), org.member), "not_found");
    await expectErrorEnvelope(await openLink(members.token, outsider), "not_found");
    await expectErrorEnvelope(await openLink(members.token, org.guest), "not_found");
  });

  test("Behaviour 19: a revoked link gives 404 share_link_revoked, an expired one 404 share_link_expired, and a trashed asset 404 not_found", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    const revoked = await makeLink(org.owner, doc.id);
    expect((await api(target(), "DELETE", linksPath(doc.id, `/${revoked.id}`), { cookie: org.owner.cookie })).status).toBe(204);
    await expectErrorEnvelope(await openLink(revoked.token, org.member), "share_link_revoked");

    const expired = await makeLink(org.owner, doc.id);
    await setShareLinkExpiresAt(target(), expired.id, 0);
    await expectErrorEnvelope(await openLink(expired.token, org.member), "share_link_expired");

    const trashedDoc = await createAsset(org.owner, "Old draft");
    const trashedLink = await makeLink(org.owner, trashedDoc.id);
    await trashAsset(target(), trashedDoc.id);
    await expectErrorEnvelope(await openLink(trashedLink.token, org.member), "not_found");
  });

  test("Behaviour 19: a body without a token is 400 invalid_request on /token", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);

    const envelope = await expectErrorEnvelope(
      await api(target(), "POST", OPEN, { cookie: org.member.cookie, body: {} }),
      "invalid_request",
    );
    expect(fieldsOf(envelope)).toContain("/token");
  });
});
