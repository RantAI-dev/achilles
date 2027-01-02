// Contract for the closed kinds (doc, sheet, slide): no door creates one, copies one, brings
// one back from Trash, makes one from a chat, restores an older version of one, or imports one;
// the last three ways have no route at all and answer 404 with a session, on both doors.
// A document that already exists keeps working (the last three tests). Statuses and error codes
// are asserted, never message text; a create refusal also names its field.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import { type ContractFetch, type ContractFixtures, type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { attachedFile, bytesOf, createAssetAs, ORG_QUOTA_LIMIT, setOrgStorage } from "./workspace-files-fixtures.ts";
import { oldAsset, syncOrgTuples, type Asset, type AssetKind } from "./workspace-fixtures.ts";
import {
  ASSETS,
  CHAT_TITLE,
  createSpace,
  docCards,
  driveIds,
  fieldsOf,
  grant,
  key,
  launchRoom,
  postChatDoc,
  spaceIds,
  trashIds,
} from "./workspace-closed-kinds-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

const CLOSED: AssetKind[] = ["doc", "sheet", "slide"];


describeContract("workspace-assets", (target) => {
  async function getAsset(caller: Person, id: string): Promise<Asset> {
    return json<Asset>(await api(target(), "GET", `${ASSETS}/${id}`, { cookie: caller.cookie }), 200);
  }

  function createRaw(caller: Person, body: Record<string, unknown>): Promise<Response> {
    return api(target(), "POST", ASSETS, { cookie: caller.cookie, body });
  }

  function duplicateRaw(caller: Person, id: string, body: Record<string, unknown> = {}): Promise<Response> {
    return api(target(), "POST", `${ASSETS}/${id}/duplicate`, { cookie: caller.cookie, body });
  }

  test("create: a closed kind is 400 on /kind in My Drive and in a Space the caller may edit, and no row appears", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const space = await createSpace(target(), org.owner, { name: "Editable", visibility: "company", defaultAccess: "edit" });
    const driveBefore = await driveIds(target(), org.owner);
    const spaceBefore = await spaceIds(target(), org.owner, space.id);

    for (const kind of CLOSED) {
      expect(fieldsOf(await expectErrorEnvelope(await createRaw(org.owner, { kind, title: `Plan ${kind}` }), "invalid_request"))).toContain("/kind");
      expect(
        fieldsOf(await expectErrorEnvelope(await createRaw(org.owner, { kind, title: `Plan ${kind}`, spaceId: space.id }), "invalid_request")),
      ).toContain("/kind");
      // An empty title together with a closed kind still names /kind.
      expect(fieldsOf(await expectErrorEnvelope(await createRaw(org.owner, { kind, title: "   " }), "invalid_request"))).toContain("/kind");
    }
    expect(await driveIds(target(), org.owner)).toEqual(driveBefore);
    expect(await spaceIds(target(), org.owner, space.id)).toEqual(spaceBefore);
  });

  test("create: a Space the caller cannot see is 404 and a view-only Space is 403, also for a closed kind", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const editable = await createSpace(target(), org.owner, { name: "Editable", visibility: "company", defaultAccess: "edit" });
    expect(fieldsOf(await expectErrorEnvelope(await createRaw(org.owner, { kind: "doc", title: "Plan", spaceId: editable.id }), "invalid_request"))).toContain(
      "/kind",
    );

    const hidden = await createSpace(target(), org.owner, { name: "Hidden", visibility: "private", managerIds: [org.owner.userId] });
    const viewOnly = await createSpace(target(), org.owner, { name: "Read only", visibility: "company", defaultAccess: "view" });
    for (const kind of CLOSED) {
      await expectErrorEnvelope(await createRaw(org.member, { kind, title: "Plan", spaceId: hidden.id }), "not_found");
      await expectErrorEnvelope(await createRaw(org.member, { kind, title: "Plan", spaceId: viewOnly.id }), "permission_denied");
    }
  });

  test("create: a closed kind is still 400 on /kind in an organization without free storage", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT, 0, 0);
    await expectErrorEnvelope(await createRaw(org.owner, { kind: "base", title: "Plan" }), "workspace_storage_limit_reached");
    for (const kind of CLOSED) {
      expect(fieldsOf(await expectErrorEnvelope(await createRaw(org.owner, { kind, title: "Plan" }), "invalid_request"))).toContain("/kind");
    }
  });

  test("duplicate: a closed kind is 409 conflict for its owner, a viewer with a grant and a member who edits its Space, and no copy appears", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const space = await createSpace(target(), org.owner, { name: "Editable", visibility: "company", defaultAccess: "edit" });

    for (const kind of CLOSED) {
      const source = await oldAsset(target(), org.owner, kind, `Plan ${kind}`);
      await grant(target(), org.owner, source.id, org.member.email, "viewer");
      const ownerBefore = await driveIds(target(), org.owner);
      const memberBefore = await driveIds(target(), org.member);

      await expectErrorEnvelope(await duplicateRaw(org.owner, source.id), "conflict");
      await expectErrorEnvelope(await duplicateRaw(org.member, source.id), "conflict");
      expect(await driveIds(target(), org.owner)).toEqual(ownerBefore);
      expect(await driveIds(target(), org.member)).toEqual(memberBefore);

      const inSpace = await oldAsset(target(), org.owner, kind, `Space ${kind}`, space.id);
      const spaceBefore = await spaceIds(target(), org.owner, space.id);
      await expectErrorEnvelope(await duplicateRaw(org.member, inSpace.id), "conflict");
      expect(await spaceIds(target(), org.owner, space.id)).toEqual(spaceBefore);
    }
  });

  test("duplicate: a stranger is 404, a guest who may not copy is 403, an invalid title is still 409 and a trashed one is 409 asset_trashed", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const outsider = await person(target(), "member", org.orgId);

    for (const kind of CLOSED) {
      const source = await oldAsset(target(), org.owner, kind, `Plan ${kind}`);
      // The refusal wins over the title check.
      await expectErrorEnvelope(await duplicateRaw(org.owner, source.id, { title: "   " }), "conflict");
      await expectErrorEnvelope(await duplicateRaw(outsider, source.id), "not_found");

      await grant(target(), org.owner, source.id, org.guest.email, "viewer");
      await expectErrorEnvelope(await duplicateRaw(org.guest, source.id), "permission_denied");

      await json(await api(target(), "POST", `${ASSETS}/${source.id}/trash`, { cookie: org.owner.cookie }), 200);
      await expectErrorEnvelope(await duplicateRaw(org.owner, source.id), "asset_trashed");
    }
  });

  test("restore from Trash: a closed kind is 409 conflict for its owner and stays in Trash, a stranger is 404, a viewer without the right is 403, and purge afterwards works", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const outsider = await person(target(), "member", org.orgId);

    for (const kind of CLOSED) {
      const source = await oldAsset(target(), org.owner, kind, `Plan ${kind}`);
      await grant(target(), org.owner, source.id, org.member.email, "viewer");
      await json(await api(target(), "POST", `${ASSETS}/${source.id}/trash`, { cookie: org.owner.cookie }), 200);

      await expectErrorEnvelope(await api(target(), "POST", `${ASSETS}/${source.id}/restore`, { cookie: org.owner.cookie }), "conflict");
      expect((await getAsset(org.owner, source.id)).trashedAt).not.toBeNull();
      expect(await trashIds(target(), org.owner)).toContain(source.id);

      await expectErrorEnvelope(await api(target(), "POST", `${ASSETS}/${source.id}/restore`, { cookie: outsider.cookie }), "not_found");
      await expectErrorEnvelope(await api(target(), "POST", `${ASSETS}/${source.id}/restore`, { cookie: org.member.cookie }), "permission_denied");

      expect((await api(target(), "DELETE", `${ASSETS}/${source.id}`, { cookie: org.owner.cookie })).status).toBe(204);
      await expectErrorEnvelope(await api(target(), "GET", `${ASSETS}/${source.id}`, { cookie: org.owner.cookie }), "not_found");
    }
  });

  test("document from a chat: 404 with a session on both doors, no card and no new file", async () => {
    const { creator, member, channel } = await launchRoom(target());
    const before = await driveIds(target(), creator);
    await expectErrorEnvelope(await postChatDoc(target(), creator, channel.id, { title: CHAT_TITLE }), "not_found");
    await expectErrorEnvelope(await postChatDoc(target(), member, channel.id, { title: CHAT_TITLE }), "not_found");
    expect(await docCards(target(), creator, channel.id)).toEqual([]);
    expect(await driveIds(target(), creator)).toEqual(before);
  });

  test("restore of a document version: 404 with a session on both doors", async () => {
    const org = await orgWithRoles(target());
    const asset = await oldAsset(target(), org.owner, "doc", "Plan");
    await expectErrorEnvelope(
      await api(target(), "POST", `/v1/crdt/${asset.id}/versions/${Bun.randomUUIDv7()}/restore`, {
        cookie: org.owner.cookie,
        body: { expectedGeneration: 1 },
      }),
      "not_found",
    );
  });

  test("import: office.import is not listed", async () => {
    const member = await person(target(), "member");
    const me = await json<{ capabilities: string[] }>(await api(target(), "GET", "/v1/auth/me", { cookie: member.cookie }), 200);
    expect(me.capabilities).not.toContain("office.import");
  });

  test("an existing document can be read, renamed, shared, moved, trashed and purged", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const space = await createSpace(target(), org.owner, { name: "Editable", visibility: "company", defaultAccess: "edit" });
    const asset = await oldAsset(target(), org.owner, "doc", "Plan");
    expect((await getAsset(org.owner, asset.id)).kind).toBe("doc");

    const renamed = await json<Asset>(await api(target(), "PATCH", `${ASSETS}/${asset.id}`, { cookie: org.owner.cookie, body: { title: "Plan v2" } }), 200);
    expect(renamed.title).toBe("Plan v2");

    await grant(target(), org.owner, asset.id, org.member.email, "viewer");
    expect((await getAsset(org.member, asset.id)).id).toBe(asset.id);

    const moved = await json<Asset>(
      await api(target(), "POST", `${ASSETS}/${asset.id}/move`, { cookie: org.owner.cookie, body: { spaceId: space.id } }),
      200,
    );
    expect(moved.space?.id).toBe(space.id);

    await json(await api(target(), "POST", `${ASSETS}/${asset.id}/trash`, { cookie: org.owner.cookie }), 200);
    expect((await api(target(), "DELETE", `${ASSETS}/${asset.id}`, { cookie: org.owner.cookie })).status).toBe(204);
    await expectErrorEnvelope(await api(target(), "GET", `${ASSETS}/${asset.id}`, { cookie: org.owner.cookie }), "not_found");
  });

  test("a file duplicates and restores as before", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const file = await attachedFile(target(), org.owner, { filename: "notes.txt", contentType: "text/plain", bytes: bytesOf("hello") });

    const copy = await json<Asset>(await duplicateRaw(org.owner, file.id), 201);
    expect(copy.kind).toBe("file");
    expect(copy.id).not.toBe(file.id);

    await json(await api(target(), "POST", `${ASSETS}/${file.id}/trash`, { cookie: org.owner.cookie }), 200);
    const restored = await json<Asset>(await api(target(), "POST", `${ASSETS}/${file.id}/restore`, { cookie: org.owner.cookie }), 200);
    expect(restored.trashedAt).toBeNull();
    expect(restored.kind).toBe("file");
  });

  test("base and form can be created and restored", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    for (const kind of ["base", "form"] as const) {
      const asset = await createAssetAs(target(), org.owner, { kind, title: `New ${kind}` });
      expect(asset.kind).toBe(kind);
      await json(await api(target(), "POST", `${ASSETS}/${asset.id}/trash`, { cookie: org.owner.cookie }), 200);
      const restored = await json<Asset>(await api(target(), "POST", `${ASSETS}/${asset.id}/restore`, { cookie: org.owner.cookie }), 200);
      expect(restored.kind).toBe(kind);
      expect(restored.trashedAt).toBeNull();
    }
  });
});

// The import routes are gone on the server too; the demo door below answers the same way.
describeContract("office imports", (target) => {
  test("import: 404 with a session", async () => {
    const member = await person(target(), "member");
    const id = Bun.randomUUIDv7();
    await expectErrorEnvelope(
      await api(target(), "POST", "/v1/office/imports", { cookie: member.cookie, body: { blobId: id, format: "docx" } }),
      "not_found",
    );
    await expectErrorEnvelope(await api(target(), "GET", `/v1/office/imports/${id}`, { cookie: member.cookie }), "not_found");
    await expectErrorEnvelope(
      await api(target(), "POST", `/v1/office/imports/${id}/cancel`, { cookie: member.cookie }),
      "not_found",
    );
  });
});

// The browser demo builds no import, so its door does not know the routes.
describe("office imports (demo transport)", () => {
  test("the demo door has no import routes", async () => {
    const transport = await import("../../apps/web/src/demo/transport.ts");
    const fetch = transport.contractFetch as ContractFetch;
    const demo: ContractTarget = {
      name: "demo",
      fetch,
      fixtures: transport.contractFixtures as unknown as ContractFixtures,
      external: fetch,
      openSocket: (url, headers) => new transport.contractSocket(url, { headers }) as unknown as WebSocket,
    };
    const member = await person(demo, "member");
    const id = Bun.randomUUIDv7();
    const start = { blobId: id, format: "docx", title: "Meeting notes", spaceId: null };

    await expectErrorEnvelope(await api(demo, "POST", "/v1/office/imports", { cookie: member.cookie, body: start }), "not_found");
    await expectErrorEnvelope(await api(demo, "GET", `/v1/office/imports/${id}`, { cookie: member.cookie }), "not_found");
    await expectErrorEnvelope(await api(demo, "POST", `/v1/office/imports/${id}/cancel`, { cookie: member.cookie }), "not_found");
  });
});

test("the import routes stay in the schema", () => {
  const paths = openapi.paths as Record<string, unknown>;
  expect(Object.keys(paths).filter((p) => p.startsWith("/v1/office/")).sort()).toEqual([
    "/v1/office/imports",
    "/v1/office/imports/{importId}",
    "/v1/office/imports/{importId}/cancel",
  ]);
  expect([...openapi.components.schemas.ImportJobResponse.required].sort()).toEqual([
    "createdAt",
    "dropped",
    "error",
    "finishedAt",
    "format",
    "id",
    "resultAssetId",
    "spaceId",
    "startedAt",
    "status",
    "title",
    "updatedAt",
  ]);
});
