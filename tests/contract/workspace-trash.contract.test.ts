// Contract for Trash on both doors (W4-2w): trash and restore round trips, the Trash view, every
// mutation a trashed asset refuses, who may trash, restore and purge, restore after the Space is
// gone, permanent purge, and Empty Trash. Statuses and error codes follow the server
// (crates/achilles-workspace/src/assets/trash.rs and purge.rs); message text is never asserted.
import { SQL } from "bun";
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope, type ContractTarget } from "./harness.ts";
import { exec } from "./fixtures.ts";
import { api, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import {
  ASSETS_PATH,
  attachedFile,
  createAssetAs,
  createSpaceAs,
  freshOrg,
  initUpload,
  jpegBytes,
  putThumbnail,
  webpBytes,
} from "./workspace-files-fixtures.ts";
import { type Asset, oldAsset, syncOrgTuples } from "./workspace-fixtures.ts";

const SPACES_PATH = "/v1/workspace/spaces";
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

function assetPath(id: string, rest = ""): string {
  return `${ASSETS_PATH}/${id}${rest}`;
}

/** Sets one trashed asset's timestamps behind the API, so the Trash order is exact on both doors. */
async function setTrashedAt(target: ContractTarget, assetId: string, isoTime: string): Promise<void> {
  if (target.name === "demo") {
    const { contractWorkspace } = await import("../../apps/web/src/demo/transport.ts");
    contractWorkspace.setTrashedAt(assetId, isoTime);
    return;
  }
  await exec(
    "UPDATE workspace_assets SET trashed_at = $1::timestamptz, purge_at = $1::timestamptz + interval '30 days' WHERE id = $2",
    isoTime,
    assetId,
  );
}

/**
 * Deletes one Space row behind the API, leaving a trashed asset pointing at nothing, the way the
 * server's restore expects once Space deletion ships. The server drops the row with replication
 * off on one single-connection client, as crates/achilles-workspace/tests/trash_pg.rs does.
 */
async function deleteSpaceBehindApi(target: ContractTarget, spaceId: string): Promise<void> {
  if (target.name === "demo") {
    const { contractWorkspace } = await import("../../apps/web/src/demo/transport.ts");
    contractWorkspace.deleteSpace(spaceId);
    return;
  }
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is unset. Run the suite with scripts/check.sh --part contract.");
  const client = new SQL(url, { max: 1 });
  try {
    await client.unsafe("SET session_replication_role = replica");
    await client.unsafe("DELETE FROM workspace_spaces WHERE id = $1", [spaceId]);
    await client.unsafe("SET session_replication_role = DEFAULT");
  } finally {
    await client.close();
  }
}

describeContract("workspace-trash", (target) => {
  async function trash(caller: Person, id: string): Promise<Asset> {
    return json<Asset>(await api(target(), "POST", assetPath(id, "/trash"), { cookie: caller.cookie }), 200);
  }

  async function restore(caller: Person, id: string): Promise<Asset> {
    return json<Asset>(await api(target(), "POST", assetPath(id, "/restore"), { cookie: caller.cookie }), 200);
  }

  async function getAsset(caller: Person, id: string): Promise<Asset> {
    return json<Asset>(await api(target(), "GET", assetPath(id), { cookie: caller.cookie }), 200);
  }

  async function list(caller: Person, query: string): Promise<{ data: Asset[]; nextCursor: string | null }> {
    return json(await api(target(), "GET", `${ASSETS_PATH}?${query}`, { cookie: caller.cookie }), 200);
  }

  async function grant(caller: Person, assetId: string, email: string, role: string): Promise<{ id: string }> {
    return json(await api(target(), "POST", assetPath(assetId, "/grants"), { cookie: caller.cookie, body: { email, role } }), 201);
  }

  test("trash and restore round trip: fields, a second trash, and purge then 404", async () => {
    const org = await freshOrg(target());
    const asset = await createAssetAs(target(), org.owner, { kind: "base", title: "Disposable" });
    expect(asset.trashedAt).toBeNull();
    expect(asset.purgeAt).toBeNull();

    const trashed = await trash(org.owner, asset.id);
    expect(trashed.trashedAt).not.toBeNull();
    expect(trashed.purgeAt).not.toBeNull();
    expect(Date.parse(trashed.purgeAt as string) - Date.parse(trashed.trashedAt as string)).toBe(THIRTY_DAYS_MS);
    // A trashed asset offers no mutation, and stays readable.
    expect(trashed.access).toEqual({ role: "owner", canRename: false, canMove: false, canShare: false, canDuplicate: false });
    expect((await getAsset(org.owner, asset.id)).trashedAt).toBe(trashed.trashedAt);

    await expectErrorEnvelope(
      await api(target(), "POST", assetPath(asset.id, "/trash"), { cookie: org.owner.cookie }),
      "asset_trashed",
    );

    const restored = await restore(org.owner, asset.id);
    expect(restored.trashedAt).toBeNull();
    expect(restored.purgeAt).toBeNull();
    expect(restored.access.canRename).toBe(true);

    await trash(org.owner, asset.id);
    expect((await api(target(), "DELETE", assetPath(asset.id), { cookie: org.owner.cookie })).status).toBe(204);
    await expectErrorEnvelope(await api(target(), "GET", assetPath(asset.id), { cookie: org.owner.cookie }), "not_found");
    await expectErrorEnvelope(
      await api(target(), "POST", assetPath(asset.id, "/restore"), { cookie: org.owner.cookie }),
      "not_found",
    );
  });

  test("restore and purge of a live asset are 409 conflict", async () => {
    const org = await freshOrg(target());
    const asset = await createAssetAs(target(), org.owner, { kind: "base", title: "Live" });

    await expectErrorEnvelope(
      await api(target(), "POST", assetPath(asset.id, "/restore"), { cookie: org.owner.cookie }),
      "conflict",
    );
    await expectErrorEnvelope(
      await api(target(), "DELETE", assetPath(asset.id), { cookie: org.owner.cookie }),
      "conflict",
    );
    expect((await getAsset(org.owner, asset.id)).trashedAt).toBeNull();
  });

  // The server's restore judges not-trashed (409 `conflict`) before the
  // owner-or-Space-manager permission (crates/achilles-workspace/src/assets/trash.rs
  // `restore_asset`), so a non-manager editor restoring a live asset gets the
  // conflict, not `permission_denied` — the reverse of purge, judged earlier.
  test("a non-manager restoring a live asset is 409 conflict, before permission", async () => {
    const org = await freshOrg(target());
    const editor = await person(target(), "member", org.orgId);
    const space = await createSpaceAs(target(), org.owner, {
      name: "Rules",
      visibility: "company",
      defaultAccess: "view",
      managerIds: [org.owner.userId],
    });
    const asset = await createAssetAs(target(), org.owner, { kind: "base", title: "Live", spaceId: space.id });
    await grant(org.owner, asset.id, editor.email, "editor");

    await expectErrorEnvelope(
      await api(target(), "POST", assetPath(asset.id, "/restore"), { cookie: editor.cookie }),
      "conflict",
    );
    expect((await getAsset(org.owner, asset.id)).trashedAt).toBeNull();
  });

  test("the Trash view is newest trashedAt first, and a trashed asset leaves every other view", async () => {
    const org = await freshOrg(target());
    const space = await createSpaceAs(target(), org.owner, { name: "Launch", visibility: "company", defaultAccess: "edit" });
    const inSpace = await createAssetAs(target(), org.owner, { kind: "base", title: "In space", spaceId: space.id });
    const first = await createAssetAs(target(), org.owner, { kind: "base", title: "First trashed" });
    const second = await createAssetAs(target(), org.owner, { kind: "base", title: "Second trashed" });
    expect((await api(target(), "PUT", assetPath(inSpace.id, "/star"), { cookie: org.owner.cookie })).status).toBe(204);
    await grant(org.owner, inSpace.id, org.member.email, "viewer");

    await trash(org.owner, inSpace.id);
    await trash(org.owner, first.id);
    await trash(org.owner, second.id);
    await setTrashedAt(target(), inSpace.id, "2026-12-01T00:00:00.000Z");
    await setTrashedAt(target(), first.id, "2026-12-02T00:00:00.000Z");
    await setTrashedAt(target(), second.id, "2026-12-03T00:00:00.000Z");

    const page = await list(org.owner, "view=trash&limit=2");
    expect(page.data.map((a) => a.id)).toEqual([second.id, first.id]);
    expect(page.nextCursor).not.toBeNull();
    const rest = await list(org.owner, `view=trash&limit=2&cursor=${encodeURIComponent(page.nextCursor as string)}`);
    expect(rest.data.map((a) => a.id)).toEqual([inSpace.id]);
    expect(rest.nextCursor).toBeNull();

    // A member who can view the Space but may not restore its assets sees none of this Trash.
    expect((await list(org.member, "view=trash")).data).toEqual([]);

    expect((await list(org.owner, "view=my_drive")).data.map((a) => a.id)).not.toContain(first.id);
    expect((await list(org.owner, `view=space&spaceId=${space.id}`)).data.map((a) => a.id)).not.toContain(inSpace.id);
    expect((await list(org.owner, "view=starred")).data.map((a) => a.id)).not.toContain(inSpace.id);
    expect((await list(org.member, "view=shared_with_me")).data.map((a) => a.id)).not.toContain(inSpace.id);
    // Unstarring the trashed asset is still allowed.
    expect((await api(target(), "DELETE", assetPath(inSpace.id, "/star"), { cookie: org.owner.cookie })).status).toBe(204);
  });

  test("every mutation of a trashed asset is refused with 409 asset_trashed", async () => {
    const org = await freshOrg(target());
    const grantee = await person(target(), "member", org.orgId);
    const space = await createSpaceAs(target(), org.owner, { name: "Launch", visibility: "company", defaultAccess: "edit" });

    const file = await attachedFile(target(), org.owner, {
      filename: "photo.jpg",
      contentType: "image/jpeg",
      bytes: jpegBytes(800, 600),
    });
    const docGrant = await grant(org.owner, file.id, grantee.email, "viewer");
    const link = await json<{ id: string; token: string }>(
      await api(target(), "POST", assetPath(file.id, "/share-links"), { cookie: org.owner.cookie, body: { role: "viewer" } }),
      201,
    );
    expect((await api(target(), "PUT", assetPath(file.id, "/star"), { cookie: org.owner.cookie })).status).toBe(204);
    const doc = await oldAsset(target(), org.owner, "doc", "Trashed doc");
    await trash(org.owner, doc.id);

    await trash(org.owner, file.id);
    const asOwner = org.owner.cookie;
    const refused: [string, Promise<Response>][] = [
      ["rename", api(target(), "PATCH", assetPath(file.id), { cookie: asOwner, body: { title: "New name" } })],
      ["move", api(target(), "POST", assetPath(file.id, "/move"), { cookie: asOwner, body: { spaceId: space.id } })],
      ["duplicate", api(target(), "POST", assetPath(file.id, "/duplicate"), { cookie: asOwner, body: {} })],
      ["star", api(target(), "PUT", assetPath(file.id, "/star"), { cookie: asOwner })],
      ["grant create", api(target(), "POST", assetPath(file.id, "/grants"), { cookie: asOwner, body: { email: grantee.email, role: "editor" } })],
      ["grant change", api(target(), "PATCH", assetPath(file.id, `/grants/${docGrant.id}`), { cookie: asOwner, body: { role: "editor" } })],
      ["grant remove", api(target(), "DELETE", assetPath(file.id, `/grants/${docGrant.id}`), { cookie: asOwner })],
      ["grantee leaving", api(target(), "DELETE", assetPath(file.id, `/grants/${docGrant.id}`), { cookie: grantee.cookie })],
      ["share link create", api(target(), "POST", assetPath(file.id, "/share-links"), { cookie: asOwner, body: { role: "viewer" } })],
      ["share link change", api(target(), "PATCH", assetPath(file.id, `/share-links/${link.id}`), { cookie: asOwner, body: { role: "editor" } })],
      ["share link revoke", api(target(), "DELETE", assetPath(file.id, `/share-links/${link.id}`), { cookie: asOwner })],
      ["thumbnail", putThumbnail(target(), org.owner, file.id, webpBytes(320, 240), "image/webp")],
      ["download", api(target(), "GET", assetPath(file.id, "/download"), { cookie: asOwner })],
    ];
    for (const [name, pending] of refused) {
      const res = await pending;
      expect(res.status, name).toBe(409);
      await expectErrorEnvelope(res.clone(), "asset_trashed");
    }
    // An upload aimed at the trashed Doc itself is refused the same way.
    await expectErrorEnvelope(
      await initUpload(target(), org.owner, { filename: "image.png", contentType: "image/png", bytes: jpegBytes(10, 10), assetId: doc.id }),
      "asset_trashed",
    );
    // Through a share link the trashed file reads as absent, not as trashed.
    await expectErrorEnvelope(
      await api(target(), "POST", "/v1/workspace/share-links/download", { cookie: asOwner, body: { token: link.token } }),
      "not_found",
    );
    // Nothing it refused changed, and unstarring is allowed.
    const after = await getAsset(org.owner, file.id);
    expect(after.title).toBe(file.title);
    expect(after.trashedAt).not.toBeNull();
    expect((await api(target(), "DELETE", assetPath(file.id, "/star"), { cookie: asOwner })).status).toBe(204);
  });

  test("who may trash, restore and purge: owner or Space manager, judged as the server judges", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const manager = await person(target(), "member", org.orgId);
    const editor = await person(target(), "member", org.orgId);
    const viewer = org.member;
    const space = await createSpaceAs(target(), org.owner, {
      name: "Rules",
      visibility: "company",
      defaultAccess: "view",
      managerIds: [org.owner.userId, manager.userId],
    });
    const asset = await createAssetAs(target(), org.owner, { kind: "base", title: "Shared", spaceId: space.id });
    await grant(org.owner, asset.id, editor.email, "editor");

    // An editor (direct grant) and a plain viewer of the Space may not trash it.
    await expectErrorEnvelope(
      await api(target(), "POST", assetPath(asset.id, "/trash"), { cookie: editor.cookie }),
      "permission_denied",
    );
    await expectErrorEnvelope(
      await api(target(), "POST", assetPath(asset.id, "/trash"), { cookie: viewer.cookie }),
      "permission_denied",
    );
    // The manager trashes and restores it; the editor may do neither.
    await trash(manager, asset.id);
    expect((await list(manager, "view=trash")).data.map((a) => a.id)).toContain(asset.id);
    await expectErrorEnvelope(
      await api(target(), "POST", assetPath(asset.id, "/trash"), { cookie: editor.cookie }),
      "asset_trashed",
    );
    await expectErrorEnvelope(
      await api(target(), "POST", assetPath(asset.id, "/restore"), { cookie: editor.cookie }),
      "permission_denied",
    );
    await expectErrorEnvelope(
      await api(target(), "DELETE", assetPath(asset.id), { cookie: editor.cookie }),
      "permission_denied",
    );
    await restore(manager, asset.id);

    // A live asset: the editor's purge is permission first, the owner's is the conflict.
    await expectErrorEnvelope(
      await api(target(), "DELETE", assetPath(asset.id), { cookie: editor.cookie }),
      "permission_denied",
    );
    await expectErrorEnvelope(
      await api(target(), "DELETE", assetPath(asset.id), { cookie: org.owner.cookie }),
      "conflict",
    );

    // The manager purges the trashed asset; after that it is gone for everyone.
    await trash(manager, asset.id);
    expect((await api(target(), "DELETE", assetPath(asset.id), { cookie: manager.cookie })).status).toBe(204);
    await expectErrorEnvelope(await api(target(), "GET", assetPath(asset.id), { cookie: org.owner.cookie }), "not_found");

    // In My Drive only the owner trashes, even against a direct editor grant.
    const own = await createAssetAs(target(), org.owner, { kind: "base", title: "Mine" });
    await grant(org.owner, own.id, editor.email, "editor");
    await grant(org.owner, own.id, org.guest.email, "editor");
    await expectErrorEnvelope(
      await api(target(), "POST", assetPath(own.id, "/trash"), { cookie: editor.cookie }),
      "permission_denied",
    );
    await expectErrorEnvelope(
      await api(target(), "POST", assetPath(own.id, "/trash"), { cookie: org.guest.cookie }),
      "permission_denied",
    );

    // A private Space the outsider cannot view reads as absent for trash, restore and purge.
    const outsider = await person(target(), "member", org.orgId);
    const closed = await createSpaceAs(target(), org.owner, {
      name: "Closed",
      visibility: "private",
      managerIds: [org.owner.userId],
      memberIds: [viewer.userId],
    });
    const closedAsset = await createAssetAs(target(), org.owner, { kind: "base", title: "Closed doc", spaceId: closed.id });
    await trash(org.owner, closedAsset.id);
    await expectErrorEnvelope(
      await api(target(), "POST", assetPath(closedAsset.id, "/trash"), { cookie: outsider.cookie }),
      "not_found",
    );
    await expectErrorEnvelope(
      await api(target(), "POST", assetPath(closedAsset.id, "/restore"), { cookie: outsider.cookie }),
      "not_found",
    );
    await expectErrorEnvelope(
      await api(target(), "DELETE", assetPath(closedAsset.id), { cookie: outsider.cookie }),
      "not_found",
    );
    await expectErrorEnvelope(
      await api(target(), "POST", assetPath(closedAsset.id, "/restore"), { cookie: viewer.cookie }),
      "permission_denied",
    );
  });

  test("restore when the Space is gone falls back to the owner's My Drive", async () => {
    const org = await freshOrg(target());
    const space = await createSpaceAs(target(), org.owner, {
      name: "Doomed",
      visibility: "private",
      managerIds: [org.owner.userId],
      memberIds: [org.member.userId],
    });
    const asset = await createAssetAs(target(), org.owner, { kind: "base", title: "Orphaned", spaceId: space.id });
    await trash(org.owner, asset.id);
    await deleteSpaceBehindApi(target(), space.id);

    const restored = await restore(org.owner, asset.id);
    expect(restored.space).toBeNull();
    expect(restored.trashedAt).toBeNull();
    expect((await list(org.owner, "view=my_drive")).data.map((a) => a.id)).toContain(asset.id);
    await expectErrorEnvelope(await api(target(), "GET", assetPath(asset.id), { cookie: org.member.cookie }), "not_found");
  });

  test("Empty Trash purges only the caller's trash and reports its counts", async () => {
    const org = await freshOrg(target());
    const other = await person(target(), "member", org.orgId);
    for (const title of ["One", "Two"]) {
      const asset = await createAssetAs(target(), org.owner, { kind: "base", title });
      await trash(org.owner, asset.id);
    }
    const theirs = await createAssetAs(target(), other, { kind: "base", title: "Theirs" });
    await trash(other, theirs.id);

    const emptied = await json<{
      purgedCount: number;
      skippedHeldCount: number;
      skippedRefusedCount: number;
      failedCount: number;
      hasMore: boolean;
      nextCursor: string | null;
    }>(
      await api(target(), "POST", "/v1/workspace/trash/empty", { cookie: org.owner.cookie }),
      200,
    );
    expect(emptied).toEqual({ purgedCount: 2, skippedHeldCount: 0, skippedRefusedCount: 0, failedCount: 0, hasMore: false, nextCursor: null });
    expect((await getAsset(other, theirs.id)).trashedAt).not.toBeNull();

    const again = await json<{
      purgedCount: number;
      skippedHeldCount: number;
      skippedRefusedCount: number;
      failedCount: number;
      hasMore: boolean;
      nextCursor: string | null;
    }>(
      await api(target(), "POST", "/v1/workspace/trash/empty", { cookie: org.owner.cookie }),
      200,
    );
    expect(again).toEqual({ purgedCount: 0, skippedHeldCount: 0, skippedRefusedCount: 0, failedCount: 0, hasMore: false, nextCursor: null });
    // A cursor Empty Trash never minted is refused before any purge (purge.rs trash_cursor).
    const refused = await expectErrorEnvelope(
      await api(target(), "POST", "/v1/workspace/trash/empty?cursor=not-a-cursor", { cookie: org.owner.cookie }),
      "invalid_request",
    );
    expect(refused.error.errors?.map((e) => e.field)).toEqual(["/cursor"]);
    const actions = await target().fixtures.auditActions(org.orgId);
    expect(actions.filter((action) => action === "workspace.trash_emptied")).toHaveLength(2);
  });

  // The server's answer: an org admin is a manager of every company Space (the
  // `manager org#admin` tuple in crates/achilles-workspace/src/tuples.rs), so
  // `may_trash_on` (assets/trash.rs) lets the admin trash, restore, purge and
  // Empty-Trash a member's asset there. A private Space the admin is not a
  // member of gives no such tuple, and the viewer check that runs first
  // (assets/trash.rs, assets/purge.rs) answers `not_found`.
  test("an org admin manages a member's company Space asset in Trash, but not a private Space asset", async () => {
    const org = await freshOrg(target());
    const space = await createSpaceAs(target(), org.owner, { name: "Company", visibility: "company", defaultAccess: "edit" });
    const asset = await createAssetAs(target(), org.member, { kind: "base", title: "Member's", spaceId: space.id });

    const trashed = await trash(org.admin, asset.id);
    expect(trashed.trashedAt).not.toBeNull();
    expect((await list(org.admin, "view=trash")).data.map((a) => a.id)).toContain(asset.id);
    const restored = await restore(org.admin, asset.id);
    expect(restored.trashedAt).toBeNull();
    await trash(org.admin, asset.id);
    expect((await api(target(), "DELETE", assetPath(asset.id), { cookie: org.admin.cookie })).status).toBe(204);
    await expectErrorEnvelope(await api(target(), "GET", assetPath(asset.id), { cookie: org.member.cookie }), "not_found");

    // Empty Trash by the admin purges the member's trashed asset too: the candidate set is
    // the caller's own assets plus every Space they manage (assets/purge.rs empty_trash).
    const second = await createAssetAs(target(), org.member, { kind: "base", title: "Member's second", spaceId: space.id });
    await trash(org.member, second.id);
    const emptied = await json<{
      purgedCount: number;
      skippedHeldCount: number;
      skippedRefusedCount: number;
      failedCount: number;
      hasMore: boolean;
      nextCursor: string | null;
    }>(
      await api(target(), "POST", "/v1/workspace/trash/empty", { cookie: org.admin.cookie }),
      200,
    );
    expect(emptied).toEqual({ purgedCount: 1, skippedHeldCount: 0, skippedRefusedCount: 0, failedCount: 0, hasMore: false, nextCursor: null });
    await expectErrorEnvelope(await api(target(), "GET", assetPath(second.id), { cookie: org.member.cookie }), "not_found");

    const closed = await createSpaceAs(target(), org.owner, {
      name: "Closed",
      visibility: "private",
      managerIds: [org.owner.userId],
      memberIds: [org.member.userId],
    });
    const closedAsset = await createAssetAs(target(), org.owner, { kind: "base", title: "Closed doc", spaceId: closed.id });
    await trash(org.owner, closedAsset.id);
    await expectErrorEnvelope(
      await api(target(), "POST", assetPath(closedAsset.id, "/trash"), { cookie: org.admin.cookie }),
      "not_found",
    );
    await expectErrorEnvelope(
      await api(target(), "POST", assetPath(closedAsset.id, "/restore"), { cookie: org.admin.cookie }),
      "not_found",
    );
    await expectErrorEnvelope(
      await api(target(), "DELETE", assetPath(closedAsset.id), { cookie: org.admin.cookie }),
      "not_found",
    );
  });

  // The server audits each Trash write (`asset_trashed` and `asset_restored` in
  // crates/achilles-workspace/src/assets/trash.rs, `asset_purged` in assets/purge.rs);
  // read back through the same fixture the Empty Trash case uses.
  test("trash, restore and purge are audited as the server audits them", async () => {
    const org = await freshOrg(target());
    const asset = await createAssetAs(target(), org.owner, { kind: "base", title: "Audited" });
    const count = async (action: string): Promise<number> =>
      (await target().fixtures.auditActions(org.orgId)).filter((a) => a === action).length;

    await trash(org.owner, asset.id);
    expect(await count("workspace.asset_trashed")).toBe(1);
    expect(await count("workspace.asset_restored")).toBe(0);
    expect(await count("workspace.asset_purged")).toBe(0);

    await restore(org.owner, asset.id);
    expect(await count("workspace.asset_restored")).toBe(1);

    await trash(org.owner, asset.id);
    expect(await count("workspace.asset_trashed")).toBe(2);
    expect((await api(target(), "DELETE", assetPath(asset.id), { cookie: org.owner.cookie })).status).toBe(204);
    expect(await count("workspace.asset_purged")).toBe(1);
  });
});
