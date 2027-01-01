// Contract for the W4-2a assets: My Drive, the move matrix, the trash gate, the list query and its
// cursors, and the create and duplicate statuses. Written by the lead before the build; do not edit to
// make them pass. Numbers (A4, A6, ...) refer to the W4-2a plan, section 8. Both targets (W4-2w).
import { expect, setDefaultTimeout, test } from "bun:test";

import type { ErrorEnvelope } from "./harness.ts";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles, type Page, type Person } from "./org-fixtures.ts";
import { attachedFile, bytesOf } from "./workspace-files-fixtures.ts";
import {
  type Asset,
  type AssetKind,
  oldAsset,
  setAssetsUpdatedAt,
  type Space,
  starAssetBehindApi,
  syncOrgTuples,
  trashAsset,
} from "./workspace-fixtures.ts";

const ASSETS = "/v1/workspace/assets";
const SPACES = "/v1/workspace/spaces";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

function assetPath(id: string, rest = ""): string {
  return `${ASSETS}/${id}${rest}`;
}

/** The field pointers of a 400 invalid_request, such as "/title". */
function fieldsOf(envelope: ErrorEnvelope): string[] {
  return (envelope.error.errors ?? []).map((error) => error.field);
}

describeContract("workspace-assets", (target) => {
  async function createAsset(caller: Person, body: { kind: AssetKind; title: string; spaceId?: string }): Promise<Asset> {
    return json<Asset>(await api(target(), "POST", ASSETS, { cookie: caller.cookie, body }), 201);
  }

  async function createSpace(caller: Person, body: Record<string, unknown>): Promise<Space> {
    return json<Space>(await api(target(), "POST", SPACES, { cookie: caller.cookie, body }), 201);
  }

  async function getAsset(caller: Person, id: string): Promise<Asset> {
    return json<Asset>(await api(target(), "GET", assetPath(id), { cookie: caller.cookie }), 200);
  }

  async function list(caller: Person, query: string): Promise<Page<Asset>> {
    return json<Page<Asset>>(await api(target(), "GET", `${ASSETS}?${query}`, { cookie: caller.cookie }), 200);
  }

  /** Walks every page of one list query and returns the ids in the order the server gave them. */
  async function drain(caller: Person, query: string, limit: number): Promise<{ ids: string[]; pages: number }> {
    const ids: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const cursorParam = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`;
      const page: Page<Asset> = await list(caller, `${query}&limit=${limit}${cursorParam}`);
      ids.push(...page.data.map((asset) => asset.id));
      cursor = page.nextCursor;
      pages += 1;
      if (pages > 20) throw new Error(`the list query "${query}" never ends`);
    } while (cursor !== null);
    return { ids, pages };
  }

  /** Trashes an asset behind the API, the way W4-2d will: the trash pair set by SQL. */
  async function trash(assetId: string): Promise<void> {
    await trashAsset(target(), assetId);
  }

  test("A4: My Drive is the owner's alone; an org admin gets 404; a guest owner creates, views and renames", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const asset = await createAsset(org.owner, { kind: "base", title: "Q3 plan" });
    expect(asset.space).toBeNull();
    expect(asset.owner.id).toBe(org.owner.userId);
    expect(asset.access).toEqual({ role: "owner", canRename: true, canMove: true, canShare: true, canDuplicate: true });
    expectCamelCaseKeys(asset);

    await expectErrorEnvelope(await api(target(), "GET", assetPath(asset.id), { cookie: org.admin.cookie }), "not_found");
    await expectErrorEnvelope(await api(target(), "GET", assetPath(asset.id), { cookie: org.member.cookie }), "not_found");
    expect((await list(org.owner, "view=my_drive")).data.map((listed) => listed.id)).toContain(asset.id);
    expect((await list(org.admin, "view=my_drive")).data.map((listed) => listed.id)).not.toContain(asset.id);

    const guestAsset = await createAsset(org.guest, { kind: "base", title: "Guest notes" });
    expect((await getAsset(org.guest, guestAsset.id)).id).toBe(guestAsset.id);
    const renamed = await json<Asset>(
      await api(target(), "PATCH", assetPath(guestAsset.id), { cookie: org.guest.cookie, body: { title: "Guest plan" } }),
      200,
    );
    expect(renamed.title).toBe("Guest plan");
  });

  test("A6: an asset trashed in SQL refuses rename, move, duplicate and star with 409 asset_trashed, and writes nothing", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const space = await createSpace(org.owner, { name: "Launch", visibility: "company" });
    const asset = await oldAsset(target(), org.owner, "doc", "Old draft");
    await trash(asset.id);

    await expectErrorEnvelope(
      await api(target(), "PATCH", assetPath(asset.id), { cookie: org.owner.cookie, body: { title: "New title" } }),
      "asset_trashed",
    );
    await expectErrorEnvelope(
      await api(target(), "POST", assetPath(asset.id, "/move"), { cookie: org.owner.cookie, body: { spaceId: space.id } }),
      "asset_trashed",
    );
    await expectErrorEnvelope(
      await api(target(), "POST", assetPath(asset.id, "/duplicate"), { cookie: org.owner.cookie, body: {} }),
      "asset_trashed",
    );
    await expectErrorEnvelope(await api(target(), "PUT", assetPath(asset.id, "/star"), { cookie: org.owner.cookie }), "asset_trashed");

    // The trashed asset is still readable, with its trash fields, and nothing it refused changed.
    const after = await getAsset(org.owner, asset.id);
    expect(after.title).toBe("Old draft");
    expect(after.space).toBeNull();
    expect(after.trashedAt).not.toBeNull();
    expect(after.updatedAt).toBe(asset.updatedAt);
  });

  test("A6: unstarring a trashed asset is allowed", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const asset = await createAsset(org.owner, { kind: "base", title: "Starred then trashed" });
    await starAssetBehindApi(target(), org.orgId, org.owner.userId, asset.id);
    await trash(asset.id);
    expect((await api(target(), "DELETE", assetPath(asset.id, "/star"), { cookie: org.owner.cookie })).status).toBe(204);
  });

  test("A7: the move matrix over source, destination and caller", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    // Company Spaces: members are editors of the edit Space and viewers of the view Space; guests see neither.
    const editSpace = await createSpace(org.owner, { name: "Editable", visibility: "company", defaultAccess: "edit" });
    const viewSpace = await createSpace(org.owner, { name: "Read only", visibility: "company", defaultAccess: "view" });
    const ownerDraft = await createAsset(org.owner, { kind: "base", title: "Owner draft" });
    const inEdit = await createAsset(org.owner, { kind: "base", title: "In edit", spaceId: editSpace.id });
    const inView = await createAsset(org.owner, { kind: "base", title: "In view", spaceId: viewSpace.id });
    const memberDoc = await createAsset(org.member, { kind: "base", title: "Member draft" });
    const guestDoc = await createAsset(org.guest, { kind: "base", title: "Guest draft" });

    const move = (caller: Person, id: string, spaceId: string | null) =>
      api(target(), "POST", assetPath(id, "/move"), { cookie: caller.cookie, body: { spaceId } });

    // The owner moves a My Drive asset into a Space they manage.
    expect((await json<Asset>(await move(org.owner, ownerDraft.id, editSpace.id), 200)).space?.id).toBe(editSpace.id);
    // An editor moves an asset out of an edit Space into a view Space: the destination needs editor.
    await expectErrorEnvelope(await move(org.member, inEdit.id, viewSpace.id), "permission_denied");
    // A viewer cannot move an asset out of a view Space: the source needs editor.
    await expectErrorEnvelope(await move(org.member, inView.id, editSpace.id), "permission_denied");
    // A move to the same place is 200 and writes nothing.
    const sameBefore = await getAsset(org.owner, inEdit.id);
    expect((await json<Asset>(await move(org.member, inEdit.id, editSpace.id), 200)).updatedAt).toBe(sameBefore.updatedAt);
    // Moving back to My Drive is the owner's alone.
    await expectErrorEnvelope(await move(org.member, inEdit.id, null), "permission_denied");
    expect((await json<Asset>(await move(org.owner, inEdit.id, null), 200)).space).toBeNull();
    // A guest moves their own asset into a Space they cannot view: 404, not 403.
    await expectErrorEnvelope(await move(org.guest, guestDoc.id, editSpace.id), "not_found");
    // A member moves their own My Drive asset into a Space where they are only a viewer: 403.
    await expectErrorEnvelope(await move(org.member, memberDoc.id, viewSpace.id), "permission_denied");
  });

  test("A9: every view, filter and sort, across three pages with equal sort keys, is in id order", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const ids: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      ids.push((await createAsset(org.owner, { kind: "base", title: "Same title" })).id);
    }
    // Equal updated_at on every row, so the sort key ties and only the id tie-break orders the rows.
    await setAssetsUpdatedAt(target(), ids, "2026-12-01T00:00:00Z");

    const ascending = [...ids].sort();
    for (const sort of ["updatedAt", "title", "owner", "kind", "space"]) {
      for (const prefix of ["", "-"]) {
        const { ids: got, pages } = await drain(org.owner, `view=my_drive&sort=${prefix}${sort}`, 3);
        expect(pages).toBe(3);
        expect(got).toEqual(prefix === "" ? ascending : [...ascending].reverse());
      }
    }

    // Filters: q is case-insensitive and escapes % and _; kind and ownerId narrow.
    const percent = await createAsset(org.owner, { kind: "base", title: "Budget 50% draft" });
    await createAsset(org.owner, { kind: "base", title: "Budget 500 draft" });
    const underscore = await createAsset(org.owner, { kind: "base", title: "budget_2026" });
    await createAsset(org.owner, { kind: "base", title: "budget 2026 draft" });
    const form = await createAsset(org.owner, { kind: "form", title: "Forecast" });
    const otherOwner = await createAsset(org.member, { kind: "form", title: "Forecast" });
    expect((await list(org.owner, "view=my_drive&q=50%25")).data.map((asset) => asset.id)).toEqual([percent.id]);
    expect((await list(org.owner, "view=my_drive&q=_2026")).data.map((asset) => asset.id)).toEqual([underscore.id]);
    expect((await list(org.owner, "view=my_drive&q=BUDGET&kind=base")).data.length).toBe(4);
    expect((await list(org.owner, "view=my_drive&kind=form")).data.map((asset) => asset.id)).toEqual([form.id]);
    expect((await list(org.member, "view=my_drive&ownerId=" + org.member.userId)).data.map((asset) => asset.id)).toEqual([
      otherOwner.id,
    ]);
    expect((await list(org.owner, "view=my_drive&ownerId=" + org.member.userId)).data).toEqual([]);

    // Trashed assets never appear in a list.
    await trash(form.id);
    expect((await list(org.owner, "view=my_drive&kind=form")).data).toEqual([]);

    // starred narrows by spaceId; shared_with_me is empty when no grant exists (grants are not on HTTP in W4-2a).
    const space = await createSpace(org.owner, { name: "Starred space", visibility: "company", defaultAccess: "edit" });
    const inSpace = await createAsset(org.owner, { kind: "base", title: "Starred in space", spaceId: space.id });
    await api(target(), "PUT", assetPath(inSpace.id, "/star"), { cookie: org.owner.cookie });
    expect((await list(org.owner, "view=starred")).data.map((asset) => asset.id)).toEqual([inSpace.id]);
    expect((await list(org.owner, `view=starred&spaceId=${space.id}`)).data.map((asset) => asset.id)).toEqual([inSpace.id]);
    expect((await list(org.member, "view=shared_with_me")).data).toEqual([]);
    expect((await list(org.owner, `view=space&spaceId=${space.id}`)).data.map((asset) => asset.id)).toEqual([inSpace.id]);
  });

  test("A9: a cursor replayed with other filters or another sort is 400 on /cursor; spaceId with my_drive is 400 on /spaceId", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    for (const title of ["One", "Two", "Three", "Four"]) await createAsset(org.owner, { kind: "base", title });
    const first = await list(org.owner, "view=my_drive&sort=title&limit=2");
    const cursor = first.nextCursor;
    if (cursor === null) throw new Error("four assets and limit 2 gave no nextCursor");

    const withOtherFilter = await api(target(), "GET", `${ASSETS}?view=my_drive&sort=title&limit=2&kind=base&cursor=${encodeURIComponent(cursor)}`, {
      cookie: org.owner.cookie,
    });
    expect(fieldsOf(await expectErrorEnvelope(withOtherFilter, "invalid_request"))).toContain("/cursor");
    const otherSort = await api(target(), "GET", `${ASSETS}?view=my_drive&sort=-title&limit=2&cursor=${encodeURIComponent(cursor)}`, {
      cookie: org.owner.cookie,
    });
    expect(fieldsOf(await expectErrorEnvelope(otherSort, "invalid_request"))).toContain("/cursor");

    const space = await createSpace(org.owner, { name: "Any", visibility: "company" });
    const spaceOnDrive = await api(target(), "GET", `${ASSETS}?view=my_drive&spaceId=${space.id}`, { cookie: org.owner.cookie });
    expect(fieldsOf(await expectErrorEnvelope(spaceOnDrive, "invalid_request"))).toContain("/spaceId");
    const zeroLimit = await api(target(), "GET", `${ASSETS}?view=my_drive&limit=0`, { cookie: org.owner.cookie });
    expect(fieldsOf(await expectErrorEnvelope(zeroLimit, "invalid_request"))).toContain("/limit");
  });

  test("A16 (assets): create statuses and field pointers, 404 and 403 on Spaces, duplicate of a kind with no copy hook is 409 conflict", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const readOnly = await createSpace(org.owner, { name: "Read only", visibility: "company", defaultAccess: "view" });
    const hidden = await createSpace(org.owner, { name: "Hidden", visibility: "private", managerIds: [org.owner.userId] });

    const fileKind = await api(target(), "POST", ASSETS, { cookie: org.owner.cookie, body: { kind: "file", title: "Scan" } });
    expect(fieldsOf(await expectErrorEnvelope(fileKind, "invalid_request"))).toContain("/kind");
    for (const title of [undefined, "   "]) {
      const res = await api(target(), "POST", ASSETS, { cookie: org.owner.cookie, body: { kind: "base", title } });
      expect(fieldsOf(await expectErrorEnvelope(res, "invalid_request"))).toContain("/title");
    }
    await expectErrorEnvelope(
      await api(target(), "POST", ASSETS, { cookie: org.member.cookie, body: { kind: "base", title: "Plan", spaceId: hidden.id } }),
      "not_found",
    );
    await expectErrorEnvelope(
      await api(target(), "POST", ASSETS, { cookie: org.member.cookie, body: { kind: "base", title: "Plan", spaceId: readOnly.id } }),
      "permission_denied",
    );

    for (const kind of ["form", "base"] as const) {
      const source = await createAsset(org.owner, { kind, title: "Plan" });
      await expectErrorEnvelope(await api(target(), "POST", assetPath(source.id, "/duplicate"), { cookie: org.owner.cookie, body: {} }), "conflict");
    }
  });

  test("A8 (duplicate): a file is copied to the caller, in the Space only when the caller can edit there", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const readOnly = await createSpace(org.owner, { name: "Read only", visibility: "company", defaultAccess: "view" });
    const duplicate = (caller: Person, id: string, body: Record<string, unknown>) =>
      api(target(), "POST", assetPath(id, "/duplicate"), { cookie: caller.cookie, body });

    const source = await attachedFile(target(), org.owner, {
      filename: "plan.txt",
      contentType: "text/plain",
      bytes: bytesOf("plan"),
      spaceId: readOnly.id,
    });
    const own = await json<Asset>(await duplicate(org.owner, source.id, {}), 201);
    expect(own.id).not.toBe(source.id);
    expect(own).toMatchObject({ kind: "file", title: "Copy of plan.txt", space: { id: readOnly.id }, owner: { id: org.owner.userId } });
    expect(await getAsset(org.owner, own.id)).toEqual(own);

    const viewers = await json<Asset>(await duplicate(org.member, source.id, { title: " Mine " }), 201);
    expect(viewers).toMatchObject({ kind: "file", title: "Mine", space: null, owner: { id: org.member.userId } });
    expect((await getAsset(org.owner, source.id)).title).toBe(source.title);

    const mine = await attachedFile(target(), org.owner, { filename: "plan.txt", contentType: "text/plain", bytes: bytesOf("plan") });
    expect(fieldsOf(await expectErrorEnvelope(await duplicate(org.owner, mine.id, { title: "   " }), "invalid_request"))).toContain("/title");
    await expectErrorEnvelope(await duplicate(org.member, mine.id, {}), "not_found");
  });
});
