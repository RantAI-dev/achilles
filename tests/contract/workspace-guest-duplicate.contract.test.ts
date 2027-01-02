// Contract for the guest duplicate rule: a guest may not duplicate someone else's asset into
// My Drive, because the copy would stay in the organization after the guest's access ends.
// When the caller is a guest, the copy would land in My Drive (the source is in My Drive, or
// the guest is not an editor of its Space; a direct editor grant on the asset does not count),
// and the caller does not own the source, duplicate is 403 permission_denied and the asset
// view's access.canDuplicate is false, for every kind. Everything else is unchanged.
//
// The guest Space cases need direct guest tuples on the Space, written behind the API by
// `grantGuestSpaceAccess` and `grantGuestSpaceRelation` (workspace-files-fixtures.ts), on both
// targets: a viewer-only guest may not duplicate, an editing guest duplicates into the Space.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles, type Page, type Person } from "./org-fixtures.ts";
import { type Asset, type AssetKind, oldAsset, type Space, syncOrgTuples, trashAsset } from "./workspace-fixtures.ts";
import { attachedFile, bytesOf, grantGuestSpaceAccess, grantGuestSpaceRelation } from "./workspace-files-fixtures.ts";

const ASSETS = "/v1/workspace/assets";
const SPACES = "/v1/workspace/spaces";
const NON_FILE_KINDS: AssetKind[] = ["doc", "sheet", "slide", "form", "base"];

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

describeContract("workspace-assets", (target) => {
  async function createAsset(caller: Person, body: { kind: AssetKind; title: string; spaceId?: string }): Promise<Asset> {
    // A closed kind already exists as a row; the guest rule is judged before its refusal.
    if (body.kind === "doc" || body.kind === "sheet" || body.kind === "slide") {
      return oldAsset(target(), caller, body.kind, body.title, body.spaceId);
    }
    return json<Asset>(await api(target(), "POST", ASSETS, { cookie: caller.cookie, body }), 201);
  }

  async function createSpace(caller: Person, body: Record<string, unknown>): Promise<Space> {
    return json<Space>(await api(target(), "POST", SPACES, { cookie: caller.cookie, body }), 201);
  }

  async function getAsset(caller: Person, id: string): Promise<Asset> {
    return json<Asset>(await api(target(), "GET", `${ASSETS}/${id}`, { cookie: caller.cookie }), 200);
  }

  async function myDriveIds(caller: Person): Promise<string[]> {
    const page = await json<Page<Asset>>(await api(target(), "GET", `${ASSETS}?view=my_drive&limit=100`, { cookie: caller.cookie }), 200);
    return page.data.map((asset) => asset.id);
  }

  function duplicate(caller: Person, id: string, body: Record<string, unknown> = {}): Promise<Response> {
    return api(target(), "POST", `${ASSETS}/${id}/duplicate`, { cookie: caller.cookie, body });
  }

  /** A direct grant on one asset, as the owner; the sharing routes run on both targets. */
  async function grant(caller: Person, assetId: string, email: string, role: "viewer" | "editor"): Promise<void> {
    await json(await api(target(), "POST", `${ASSETS}/${assetId}/grants`, { cookie: caller.cookie, body: { email, role } }), 201);
  }

  test("a guest with a direct viewer grant cannot duplicate for doc, sheet, slide, form or base", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const before = await myDriveIds(org.guest);

    for (const kind of NON_FILE_KINDS) {
      const source = await createAsset(org.owner, { kind, title: `Plan ${kind}` });
      await grant(org.owner, source.id, org.guest.email, "viewer");

      expect((await getAsset(org.guest, source.id)).access.canDuplicate).toBe(false);
      await expectErrorEnvelope(await duplicate(org.guest, source.id), "permission_denied");
      // The refusal wins over the title check and over the missing copy hook of form/base.
      await expectErrorEnvelope(await duplicate(org.guest, source.id, { title: "   " }), "permission_denied");
    }
    expect(await myDriveIds(org.guest)).toEqual(before);
  });

  test("a guest with a direct editor grant still cannot duplicate into My Drive", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const before = await myDriveIds(org.guest);

    for (const kind of NON_FILE_KINDS) {
      const source = await createAsset(org.owner, { kind, title: `Plan ${kind}` });
      await grant(org.owner, source.id, org.guest.email, "editor");

      const view = await getAsset(org.guest, source.id);
      expect(view.access.canRename).toBe(true);
      expect(view.access.canDuplicate).toBe(false);
      await expectErrorEnvelope(await duplicate(org.guest, source.id), "permission_denied");
    }
    expect(await myDriveIds(org.guest)).toEqual(before);
  });

  test("a direct editor grant on an asset inside a Space does not count as editing the Space", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const space = await createSpace(org.owner, { name: "Editable", visibility: "company", defaultAccess: "edit" });
    const source = await createAsset(org.owner, { kind: "doc", title: "Plan", spaceId: space.id });
    await grant(org.owner, source.id, org.guest.email, "editor");
    const before = await myDriveIds(org.guest);

    const view = await getAsset(org.guest, source.id);
    expect(view.access.canRename).toBe(true);
    expect(view.access.canDuplicate).toBe(false);
    await expectErrorEnvelope(await duplicate(org.guest, source.id), "permission_denied");
    expect(await myDriveIds(org.guest)).toEqual(before);
  });

  test("a guest who only views the Space cannot duplicate, and no copy lands in My Drive", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const space = await createSpace(org.owner, { name: "Read only", visibility: "company", defaultAccess: "view" });
    const source = await createAsset(org.owner, { kind: "doc", title: "Plan", spaceId: space.id });
    await grantGuestSpaceRelation(target(), org.orgId, space.id, org.guest.userId, "viewer");
    const before = await myDriveIds(org.guest);

    expect((await getAsset(org.guest, source.id)).access.canDuplicate).toBe(false);
    await expectErrorEnvelope(await duplicate(org.guest, source.id), "permission_denied");
    expect(await myDriveIds(org.guest)).toEqual(before);
  });

  test("a guest who edits the Space duplicates into that Space", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const space = await createSpace(org.owner, { name: "Editable", visibility: "company", defaultAccess: "view" });
    const source = await attachedFile(target(), org.owner, {
      filename: "plan.txt",
      contentType: "text/plain",
      bytes: bytesOf("plan"),
      spaceId: space.id,
    });
    await grantGuestSpaceAccess(target(), org.orgId, space.id, org.guest.userId);

    expect((await getAsset(org.guest, source.id)).access.canDuplicate).toBe(true);
    const copy = await json<Asset>(await duplicate(org.guest, source.id), 201);
    expect(copy.space?.id).toBe(space.id);
    expect(copy.owner.id).toBe(org.guest.userId);
    expect((await myDriveIds(org.guest))).not.toContain(copy.id);
  });

  test("a guest who owns the source is judged by duplication, not by the guest rule", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const source = await createAsset(org.guest, { kind: "base", title: "Guest notes" });
    const before = await myDriveIds(org.guest);

    expect((await getAsset(org.guest, source.id)).access.canDuplicate).toBe(true);
    // A Base has no copy hook, so the answer is the duplication refusal — never the guest 403.
    await expectErrorEnvelope(await duplicate(org.guest, source.id), "conflict");
    expect(await myDriveIds(org.guest)).toEqual(before);
  });

  test("a member with a direct viewer grant duplicates into their My Drive", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const source = await attachedFile(target(), org.owner, { filename: "plan.txt", contentType: "text/plain", bytes: bytesOf("plan") });
    await grant(org.owner, source.id, org.member.email, "viewer");

    expect((await getAsset(org.member, source.id)).access.canDuplicate).toBe(true);
    const copy = await json<Asset>(await duplicate(org.member, source.id), 201);
    expect(copy.space).toBeNull();
    expect(copy.owner.id).toBe(org.member.userId);
    expect(await myDriveIds(org.member)).toContain(copy.id);
  });

  test("an asset a guest cannot see stays 404, and a trashed one the guest can see stays 409 asset_trashed", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);

    const hidden = await createAsset(org.owner, { kind: "base", title: "Private" });
    await expectErrorEnvelope(await duplicate(org.guest, hidden.id), "not_found");

    const trashed = await createAsset(org.owner, { kind: "doc", title: "Old draft" });
    await grant(org.owner, trashed.id, org.guest.email, "viewer");
    await trashAsset(target(), trashed.id);
    await expectErrorEnvelope(await duplicate(org.guest, trashed.id), "asset_trashed");
  });
});
