// Contract for the W4-2b grants (PR A): the list, create, change and remove routes, their statuses and
// error codes, the recipient rules, guests, groups and the asset view's canShare. Numbers in the test
// names refer to Behaviour 1 to 11 of the W4-2b plan. Written by the test worker before the build; do
// not edit to make them pass. Server target only.
import { expect, setDefaultTimeout, test } from "bun:test";

import { exec } from "./fixtures.ts";
import type { ErrorEnvelope } from "./harness.ts";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { api, deactivateInDb, invitedPerson, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { type Asset, syncOrgTuples } from "./workspace-fixtures.ts";

const ASSETS = "/v1/workspace/assets";
const GROUPS = "/v1/user-groups";
const SPACES = "/v1/workspace/spaces";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

type GrantRole = "viewer" | "commenter" | "editor";

interface GrantSubject {
  type: "user" | "guest" | "group";
  id: string;
  displayName: string | null;
  email: string | null;
}

interface AssetGrant {
  id: string;
  subject: GrantSubject;
  role: GrantRole;
  grantedBy: string | null;
  createdAt: string;
}

interface GrantList {
  data: AssetGrant[];
  nextCursor: string | null;
}

/** The field pointers of a 400 invalid_request, such as "/email". */
function fieldsOf(envelope: ErrorEnvelope): string[] {
  return (envelope.error.errors ?? []).map((error) => error.field);
}

function grantsPath(assetId: string, rest = ""): string {
  return `${ASSETS}/${assetId}/grants${rest}`;
}

describeContract("workspace-sharing", (target) => {
  async function createAsset(caller: Person, title: string): Promise<Asset> {
    return json<Asset>(await api(target(), "POST", ASSETS, { cookie: caller.cookie, body: { kind: "doc", title } }), 201);
  }

  async function getAsset(caller: Person, id: string): Promise<Asset> {
    return json<Asset>(await api(target(), "GET", `${ASSETS}/${id}`, { cookie: caller.cookie }), 200);
  }

  async function createGroup(caller: Person, memberIds: string[], name = "Launch crew"): Promise<string> {
    const body = { handle: `g-${Bun.randomUUIDv7()}`, name, memberIds };
    const group = await json<{ id: string }>(await api(target(), "POST", GROUPS, { cookie: caller.cookie, body }), 201);
    return group.id;
  }

  /** Creates or updates one grant as `caller` and returns the raw response. */
  function postGrant(caller: Person, assetId: string, body: Record<string, unknown>): Promise<Response> {
    return api(target(), "POST", grantsPath(assetId), { cookie: caller.cookie, body });
  }

  /** Trashes an asset behind the API, the way W4-2d will: the trash pair set by SQL. */
  async function trash(assetId: string): Promise<void> {
    await exec(
      "UPDATE workspace_assets SET trashed_at = now(), purge_at = now() + interval '30 days' WHERE id = $1",
      assetId,
    );
  }

  test("Behaviour 1: the list is { data, nextCursor }, newest first, camelCase, and a group has a null email", async () => {
    const org = await orgWithRoles(target());
    const mira = await person(target(), "member", org.orgId);
    const gus = await person(target(), "guest", org.orgId);
    await syncOrgTuples(org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    const crew = await createGroup(org.owner, [mira.userId]);

    expect((await postGrant(org.owner, doc.id, { email: mira.email, role: "viewer" })).status).toBe(201);
    expect((await postGrant(org.owner, doc.id, { email: gus.email, role: "viewer" })).status).toBe(201);
    expect((await postGrant(org.owner, doc.id, { groupId: crew, role: "commenter" })).status).toBe(201);

    const list = await json<GrantList>(await api(target(), "GET", grantsPath(doc.id), { cookie: org.owner.cookie }), 200);
    expect(Object.keys(list).sort()).toEqual(["data", "nextCursor"]);
    expect(list.nextCursor).toBeNull();
    expectCamelCaseKeys(list);
    expect(list.data.map((grant) => grant.subject.type)).toEqual(["group", "guest", "user"]);

    const [groupRow, guestRow, userRow] = list.data;
    expect(groupRow.subject.id).toBe(crew);
    expect(groupRow.subject.email).toBeNull();
    expect(groupRow.role).toBe("commenter");
    expect(guestRow.subject.email).toBe(gus.email);
    expect(userRow.subject.email).toBe(mira.email);
    expect(userRow.subject.displayName).not.toBeNull();
    expect(userRow.grantedBy).toBe(org.owner.userId);

    // limit pages the list: one row, and a cursor for the rest.
    const page = await json<GrantList>(await api(target(), "GET", `${grantsPath(doc.id)}?limit=1`, { cookie: org.owner.cookie }), 200);
    expect(page.data.length).toBe(1);
    expect(page.nextCursor).not.toBeNull();
  });

  test("Behaviour 1: a viewer gets 403 permission_denied on the list, and a stranger gets 404 not_found", async () => {
    const org = await orgWithRoles(target());
    const viewer = await person(target(), "member", org.orgId);
    const stranger = await person(target(), "member", org.orgId);
    await syncOrgTuples(org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    expect((await postGrant(org.owner, doc.id, { email: viewer.email, role: "viewer" })).status).toBe(201);

    await expectErrorEnvelope(await api(target(), "GET", grantsPath(doc.id), { cookie: viewer.cookie }), "permission_denied");
    await expectErrorEnvelope(await api(target(), "GET", grantsPath(doc.id), { cookie: stranger.cookie }), "not_found");
  });

  test("Behaviour 2: a new grant is 201, a repeat for the same subject is 200 with the role set, and an email in another case still matches", async () => {
    const org = await orgWithRoles(target());
    const mira = await person(target(), "member", org.orgId);
    await syncOrgTuples(org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");

    const created = await postGrant(org.owner, doc.id, { email: mira.email, role: "viewer" });
    const grant = await json<AssetGrant>(created, 201);
    expect(grant.role).toBe("viewer");
    expect(grant.subject.type).toBe("user");
    expectCamelCaseKeys(grant);

    const repeat = await json<AssetGrant>(
      await postGrant(org.owner, doc.id, { email: mira.email.toUpperCase(), role: "editor", notify: false }),
      200,
    );
    expect(repeat.id).toBe(grant.id);
    expect(repeat.role).toBe("editor");
  });

  test("Behaviour 2: exactly one of email or groupId, else 400 invalid_request with a field pointer", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    const crew = await createGroup(org.owner, []);

    const neither = await postGrant(org.owner, doc.id, { role: "viewer" });
    expect(fieldsOf(await expectErrorEnvelope(neither, "invalid_request")).length).toBeGreaterThan(0);
    const both = await postGrant(org.owner, doc.id, { email: org.member.email, groupId: crew, role: "viewer" });
    expect(fieldsOf(await expectErrorEnvelope(both, "invalid_request")).length).toBeGreaterThan(0);
  });

  test("Behaviour 3: an unknown, other-org, invited or deactivated email and an unknown or other-org group all give 404 share_recipient_not_found with one message", async () => {
    const org = await orgWithRoles(target());
    const outsider = await person(target(), "member");
    const pending = await invitedPerson(target(), org.orgId);
    const gone = await person(target(), "member", org.orgId);
    await deactivateInDb(target(), org.orgId, gone.userId);
    const foreignOwner = await person(target(), "owner");
    const foreignGroup = await createGroup(foreignOwner, []);
    await syncOrgTuples(org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");

    const bodies = [
      { email: "nobody@sharing.test", role: "viewer" },
      { email: outsider.email, role: "viewer" },
      { email: pending.email, role: "viewer" },
      { email: gone.email, role: "viewer" },
      { groupId: crypto.randomUUID(), role: "viewer" },
      { groupId: foreignGroup, role: "viewer" },
    ];
    const messages: string[] = [];
    for (const body of bodies) {
      const envelope = await expectErrorEnvelope(await postGrant(org.owner, doc.id, body), "share_recipient_not_found");
      messages.push(envelope.error.message);
    }
    expect(new Set(messages).size).toBe(1);

    // The refused shares left no grant behind.
    const list = await json<GrantList>(await api(target(), "GET", grantsPath(doc.id), { cookie: org.owner.cookie }), 200);
    expect(list.data).toEqual([]);
  });

  test("Behaviour 4: a guest email is a guest subject", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");

    const grant = await json<AssetGrant>(await postGrant(org.owner, doc.id, { email: org.guest.email, role: "viewer" }), 201);
    expect(grant.subject.type).toBe("guest");
    expect(grant.subject.id).toBe(org.guest.userId);
  });

  test("Behaviour 5: the owner as recipient is 409 conflict", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");

    await expectErrorEnvelope(await postGrant(org.owner, doc.id, { email: org.owner.email, role: "editor" }), "conflict");
  });

  test("Behaviour 7: PATCH and DELETE need canShare; a grantee may leave but not change another grant", async () => {
    const org = await orgWithRoles(target());
    const mira = await person(target(), "member", org.orgId);
    const ben = await person(target(), "member", org.orgId);
    await syncOrgTuples(org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    const miraGrant = await json<AssetGrant>(await postGrant(org.owner, doc.id, { email: mira.email, role: "viewer" }), 201);
    const benGrant = await json<AssetGrant>(await postGrant(org.owner, doc.id, { email: ben.email, role: "viewer" }), 201);
    const grantPath = (grantId: string) => grantsPath(doc.id, `/${grantId}`);

    await expectErrorEnvelope(
      await api(target(), "PATCH", grantPath(miraGrant.id), { cookie: mira.cookie, body: { role: "editor" } }),
      "permission_denied",
    );
    await expectErrorEnvelope(await api(target(), "DELETE", grantPath(benGrant.id), { cookie: mira.cookie }), "permission_denied");

    const raised = await json<AssetGrant>(
      await api(target(), "PATCH", grantPath(benGrant.id), { cookie: org.owner.cookie, body: { role: "commenter" } }),
      200,
    );
    expect(raised.role).toBe("commenter");
    expect((await api(target(), "DELETE", grantPath(miraGrant.id), { cookie: mira.cookie })).status).toBe(204);
  });

  test("Behaviour 8: a guest gets 403 permission_denied on every grant write and on the list, even on an asset they own", async () => {
    const org = await orgWithRoles(target());
    const mira = await person(target(), "member", org.orgId);
    await syncOrgTuples(org.orgId);
    const guestDoc = await createAsset(org.guest, "Guest notes");
    const doc = await createAsset(org.owner, "Q3 plan");
    const miraGrant = await json<AssetGrant>(await postGrant(org.owner, doc.id, { email: mira.email, role: "viewer" }), 201);
    const guestGrant = await json<AssetGrant>(await postGrant(org.owner, doc.id, { email: org.guest.email, role: "viewer" }), 201);

    for (const assetId of [guestDoc.id, doc.id]) {
      await expectErrorEnvelope(await api(target(), "GET", grantsPath(assetId), { cookie: org.guest.cookie }), "permission_denied");
      await expectErrorEnvelope(await postGrant(org.guest, assetId, { email: mira.email, role: "viewer" }), "permission_denied");
    }
    const grantPath = (grantId: string) => grantsPath(doc.id, `/${grantId}`);
    await expectErrorEnvelope(
      await api(target(), "PATCH", grantPath(miraGrant.id), { cookie: org.guest.cookie, body: { role: "editor" } }),
      "permission_denied",
    );
    await expectErrorEnvelope(await api(target(), "DELETE", grantPath(miraGrant.id), { cookie: org.guest.cookie }), "permission_denied");
    await expectErrorEnvelope(await api(target(), "DELETE", grantPath(guestGrant.id), { cookie: org.guest.cookie }), "permission_denied");
  });

  test("Behaviour 8: a guest owner's canShare is false in every asset view", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(org.orgId);
    const own = await createAsset(org.guest, "Guest notes");

    const view = await getAsset(org.guest, own.id);
    expect(view.access.role).toBe("owner");
    expect(view.access.canShare).toBe(false);
  });

  test("Behaviour 9: a trashed asset refuses a grant with 409 asset_trashed", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(org.orgId);
    const doc = await createAsset(org.owner, "Old draft");
    await trash(doc.id);

    await expectErrorEnvelope(await postGrant(org.owner, doc.id, { email: org.member.email, role: "viewer" }), "asset_trashed");
  });

  test("Behaviour 11: a group editor sees the role in the asset view and finds the asset in Shared with Me", async () => {
    const org = await orgWithRoles(target());
    const ana = await person(target(), "member", org.orgId);
    await syncOrgTuples(org.orgId);
    const doc = await createAsset(org.owner, "Q3 plan");
    const crew = await createGroup(org.owner, [ana.userId]);
    expect((await postGrant(org.owner, doc.id, { groupId: crew, role: "editor" })).status).toBe(201);

    const view = await getAsset(ana, doc.id);
    expect(view.access.role).toBe("editor");
    expect(view.access.canRename).toBe(true);

    const shared = await json<{ data: Asset[]; nextCursor: string | null }>(
      await api(target(), "GET", `${ASSETS}?view=shared_with_me`, { cookie: ana.cookie }),
      200,
    );
    expect(shared.data.map((asset) => asset.id)).toContain(doc.id);
  });

  test("Behaviour 12: a grant that names the caller is 409 share_self_grant, on a new grant and on a PATCH of their own grant", async () => {
    const org = await orgWithRoles(target());
    const mira = await person(target(), "member", org.orgId);
    await syncOrgTuples(org.orgId);
    // A company Space whose default is edit: a member is an editor there, so may share.
    const space = await json<{ id: string }>(
      await api(target(), "POST", SPACES, {
        cookie: org.owner.cookie,
        body: { name: "Shared drafts", visibility: "company", defaultAccess: "edit" },
      }),
      201,
    );
    const doc = await json<Asset>(
      await api(target(), "POST", ASSETS, {
        cookie: org.owner.cookie,
        body: { kind: "doc", title: "Edit draft", spaceId: space.id },
      }),
      201,
    );

    await expectErrorEnvelope(await postGrant(mira, doc.id, { email: mira.email, role: "viewer" }), "share_self_grant");

    const miraGrant = await json<AssetGrant>(await postGrant(org.owner, doc.id, { email: mira.email, role: "viewer" }), 201);
    await expectErrorEnvelope(
      await api(target(), "PATCH", grantsPath(doc.id, `/${miraGrant.id}`), { cookie: mira.cookie, body: { role: "editor" } }),
      "share_self_grant",
    );
  });
});
