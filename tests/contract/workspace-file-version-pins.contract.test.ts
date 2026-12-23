// "Keep forever" on one version of a Drive file: the refusals of the pin route in their order, pin
// and unpin, and what neither of them touches. Runs under `drive.versions`, on the server only until
// the demo door has the module. The limit of 200 and the audit rows are covered in the server's own
// tests. Written before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectCamelCaseKeys, expectErrorEnvelope, type ErrorEnvelope } from "./harness.ts";
import { api, json, person, type Person } from "./org-fixtures.ts";
import {
  expectVersionResult,
  getAsset,
  openedLink,
  stateOf,
  textFile,
  TIMESTAMP,
  uploadVersion,
  VERSION_KEYS,
  versionsPath,
  type FileVersion,
} from "./workspace-file-versions-fixtures.ts";
import { trashAsset } from "./workspace-fixtures.ts";
import {
  ASSETS_PATH,
  attachedFile,
  createAssetAs,
  currentVersionOf,
  editSpace,
  freshOrg,
  grantGuestSpaceRelation,
  viewSpace,
  type FileAsset,
} from "./workspace-files-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

const DAY_MS = 86_400_000;
const PLAN_V1 = textFile("plan.txt", "the first draft of the plan");
const PLAN_V2 = textFile("plan-v2.csv", "item,cost\nbudget,400\n", "text/csv");

type VersionPage = { data: FileVersion[]; nextCursor: string | null; pinnedCount: number; pinLimit: number };
type PinAnswer = { version: FileVersion; pinnedCount: number; pinLimit: number };

/** The field pointers of a 400 invalid_request, sorted. */
function fieldsOf(envelope: ErrorEnvelope): string[] {
  return (envelope.error.errors ?? []).map((error) => error.field).sort();
}

describeContract("drive.versions", (target) => {
  const pinRaw = (caller: Person | undefined, assetId: string, versionId: string, body: unknown) =>
    api(target(), "PATCH", `${versionsPath(assetId)}/${versionId}`, { cookie: caller?.cookie, body });

  /** A 200 pin answer: its three fields, every field of the version and the limit. */
  async function pinned(caller: Person, assetId: string, versionId: string, isPinned: boolean): Promise<PinAnswer> {
    const answer = await json<PinAnswer>(await pinRaw(caller, assetId, versionId, { isPinned }), 200);
    expectCamelCaseKeys(answer);
    expect(Object.keys(answer).sort()).toEqual(["pinLimit", "pinnedCount", "version"]);
    expect(Object.keys(answer.version).sort()).toEqual(VERSION_KEYS);
    expect([answer.version.id, answer.version.isPinned, answer.pinLimit]).toEqual([versionId, isPinned, 200]);
    return answer;
  }

  const listOf = async (caller: Person, assetId: string) =>
    json<VersionPage>(await api(target(), "GET", versionsPath(assetId), { cookie: caller.cookie }), 200);

  /** `plan.txt` at version 1 and `plan-v2.csv` at version 2, the current one. */
  async function twoVersions(inSpace?: typeof editSpace) {
    const org = await freshOrg(target());
    const space = inSpace === undefined ? undefined : await inSpace(target(), org.owner);
    const asset = await attachedFile(target(), org.owner, { ...PLAN_V1, spaceId: space?.id });
    const first = currentVersionOf(asset).id;
    const second = (await uploadVersion(target(), org.owner, asset.id, PLAN_V2)).version.id;
    return { org, space, asset, first, second };
  }

  /** Everything a refused or repeated request must leave as it was. */
  async function historyOf(owner: Person, assetId: string) {
    const { updatedAt, currentVersion } = await getAsset(target(), owner, assetId);
    const state = await stateOf(target(), owner.orgId, assetId);
    return { ...state, updatedAt, currentVersion, page: await listOf(owner, assetId) };
  }

  test("refusals: 401 without a session, whatever the ids and the body", async () => {
    const { asset, first } = await twoVersions();

    for (const assetId of [asset.id, "not-a-uuid", crypto.randomUUID()]) {
      for (const versionId of [first, "latest"]) {
        for (const body of [{ isPinned: true }, {}, { isPinned: "yes" }]) {
          await expectErrorEnvelope(await pinRaw(undefined, assetId, versionId, body), "unauthenticated");
        }
      }
    }
  });

  test("refusals: a malformed id or body is 400 before the file is looked up", async () => {
    const { org, asset, first } = await twoVersions();
    const space = await viewSpace(target(), org.owner);
    const readable = await attachedFile(target(), org.owner, { ...PLAN_V1, spaceId: space.id });
    const doc = await createAssetAs(target(), org.owner, { kind: "doc", title: "Plan" });
    const trashed = await attachedFile(target(), org.owner, PLAN_V1);
    await trashAsset(target(), trashed.id);
    const outsider = await person(target(), "owner");
    const id = crypto.randomUUID();
    const good = { isPinned: true };
    const before = await historyOf(org.owner, asset.id);

    for (const caller of [org.owner, org.member, outsider]) {
      for (const assetId of [asset.id, readable.id, doc.id, trashed.id, crypto.randomUUID()]) {
        const bad: [string, unknown, string[]?][] = [
          ["latest", good, ["/versionId"]],
          [id, {}],
          [id, { isPinned: "yes" }],
          [id, { isPinned: 1 }],
          [id, { isPinned: null }],
          [id, { ...good, filename: "plan.txt" }],
        ];
        for (const [versionId, body, fields] of bad) {
          const envelope = await expectErrorEnvelope(await pinRaw(caller, assetId, versionId, body), "invalid_request");
          if (fields !== undefined) expect(fieldsOf(envelope)).toEqual(fields);
        }
      }
      expect(fieldsOf(await expectErrorEnvelope(await pinRaw(caller, "not-a-uuid", id, good), "invalid_request"))).toContain("/assetId");
      expect(fieldsOf(await expectErrorEnvelope(await pinRaw(caller, "not-a-uuid", "latest", good), "invalid_request"))).toEqual([
        "/assetId",
        "/versionId",
      ]);
      const unparsed = await api(target(), "PATCH", `${versionsPath(asset.id)}/${first}`, { cookie: caller.cookie, rawBody: "{" });
      await expectErrorEnvelope(unparsed, "invalid_request");
    }
    expect(await historyOf(org.owner, asset.id)).toEqual(before);
  });

  test("refusals: without access, as a guest or as a share-link reader the route is 404, also on a document and in Trash", async () => {
    const { org, asset, first } = await twoVersions();
    const reader = await person(target(), "member", org.orgId);
    const doc = await createAssetAs(target(), org.owner, { kind: "doc", title: "Plan" });
    const trashed = await attachedFile(target(), org.owner, PLAN_V1);
    for (const assetId of [asset.id, trashed.id]) {
      await openedLink(target(), org.owner, reader, assetId);
      await openedLink(target(), org.owner, org.guest, assetId, "members_and_guests");
    }
    await trashAsset(target(), trashed.id);
    const outsider = await person(target(), "owner");
    const before = await historyOf(org.owner, asset.id);

    for (const caller of [org.member, reader, org.guest, outsider]) {
      for (const assetId of [asset.id, doc.id, trashed.id]) {
        await expectErrorEnvelope(await pinRaw(caller, assetId, first, { isPinned: true }), "not_found");
      }
    }
    await expectErrorEnvelope(await pinRaw(org.owner, crypto.randomUUID(), first, { isPinned: true }), "not_found");
    expect(await historyOf(org.owner, asset.id)).toEqual(before);
  });

  test("refusals: a viewer or commenter is 403, also on a document, in Trash and for a version that is not there", async () => {
    const { org, space, asset, first, second } = await twoVersions(viewSpace);
    const doc = await createAssetAs(target(), org.owner, { kind: "doc", title: "Plan", spaceId: space?.id });
    const trashed = await attachedFile(target(), org.owner, { ...PLAN_V1, spaceId: space?.id });
    await trashAsset(target(), trashed.id);
    await grantGuestSpaceRelation(target(), org.orgId, space?.id as string, org.guest.userId, "viewer");
    const own = await attachedFile(target(), org.owner, PLAN_V1);
    const commenter = await person(target(), "member", org.orgId);
    const grant = { email: commenter.email, role: "commenter" };
    await json(await api(target(), "POST", `${ASSETS_PATH}/${own.id}/grants`, { cookie: org.owner.cookie, body: grant }), 201);
    const before = await historyOf(org.owner, asset.id);

    const viewers: [Person, string[]][] = [
      [org.member, [asset.id, doc.id, trashed.id]],
      [org.guest, [asset.id, doc.id, trashed.id]],
      [commenter, [own.id]],
    ];
    for (const [caller, assetIds] of viewers) {
      for (const assetId of assetIds) {
        for (const versionId of [first, crypto.randomUUID(), second]) {
          for (const isPinned of [true, false]) {
            await expectErrorEnvelope(await pinRaw(caller, assetId, versionId, { isPinned }), "permission_denied");
          }
        }
      }
    }
    expect(await historyOf(org.owner, asset.id)).toEqual(before);
  });

  test("refusals: for an editor a document is 409 conflict, also in Trash, and a trashed file is 409 asset_trashed", async () => {
    const { org, asset, first } = await twoVersions(editSpace);
    const doc = await createAssetAs(target(), org.owner, { kind: "doc", title: "Plan" });
    const trashedDoc = await createAssetAs(target(), org.owner, { kind: "doc", title: "Old plan" });
    await trashAsset(target(), trashedDoc.id);
    await trashAsset(target(), asset.id);
    const before = await stateOf(target(), org.orgId, asset.id);

    for (const assetId of [doc.id, trashedDoc.id]) {
      await expectErrorEnvelope(await pinRaw(org.owner, assetId, first, { isPinned: true }), "conflict");
    }
    for (const caller of [org.owner, org.member]) {
      for (const versionId of [first, crypto.randomUUID()]) {
        await expectErrorEnvelope(await pinRaw(caller, asset.id, versionId, { isPinned: true }), "asset_trashed");
      }
    }
    expect(await stateOf(target(), org.orgId, asset.id)).toEqual(before);
  });

  test("an unknown version and a version of another file are 404, also when the file is the caller's", async () => {
    const { org, asset } = await twoVersions();
    const other = await attachedFile(target(), org.owner, PLAN_V1);
    const before = await historyOf(org.owner, asset.id);
    const otherBefore = await historyOf(org.owner, other.id);

    for (const versionId of [crypto.randomUUID(), currentVersionOf(other).id]) {
      for (const isPinned of [true, false]) {
        await expectErrorEnvelope(await pinRaw(org.owner, asset.id, versionId, { isPinned }), "not_found");
      }
    }
    expect(await historyOf(org.owner, asset.id)).toEqual(before);
    expect(await historyOf(org.owner, other.id)).toEqual(otherBefore);
  });

  test("pin and unpin: every field of the answer, no date while pinned, and nothing else of the file changes", async () => {
    const { org, asset, first } = await twoVersions(editSpace);
    const before = await historyOf(org.owner, asset.id);
    const old = before.page.data[1] as FileVersion;
    expect(old.keptUntil).toMatch(TIMESTAMP);
    await Bun.sleep(5);

    const kept = await pinned(org.member, asset.id, first, true);
    expect(kept.version).toEqual({ ...old, isPinned: true, keptUntil: null });
    expect(kept.pinnedCount).toBe(1);
    const listed = await listOf(org.owner, asset.id);
    expect([listed.pinnedCount, listed.pinLimit]).toEqual([1, 200]);
    expect(listed.data).toEqual([before.page.data[0] as FileVersion, kept.version]);

    // The same value again is answered the same way and writes nothing.
    const once = await historyOf(org.owner, asset.id);
    expect(await pinned(org.owner, asset.id, first, true)).toEqual(kept);
    expect(await historyOf(org.owner, asset.id)).toEqual(once);

    const freed = await pinned(org.owner, asset.id, first, false);
    expect(freed.pinnedCount).toBe(0);
    expect(freed.version).toEqual({ ...old, keptUntil: freed.version.keptUntil });
    expect(Date.parse(freed.version.keptUntil as string)).toBeGreaterThanOrEqual(Date.now() + DAY_MS - 60_000);
    const unpinnedOnce = await historyOf(org.owner, asset.id);
    expect(await pinned(org.member, asset.id, first, false)).toEqual(freed);
    expect(await historyOf(org.owner, asset.id)).toEqual(unpinnedOnce);

    const after = await historyOf(org.owner, asset.id);
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.currentVersion).toEqual(before.currentVersion);
    expect(after.currentVersionId).toBe(before.currentVersionId);
    expect(after.storage).toEqual(before.storage);
  });

  test("the current version can be pinned, counts, and stays pinned once a newer one arrives", async () => {
    const { org, asset, first, second } = await twoVersions();

    const current = await pinned(org.owner, asset.id, second, true);
    expect([current.version.isCurrent, current.version.keptUntil, current.pinnedCount]).toEqual([true, null, 1]);
    expect((await pinned(org.owner, asset.id, first, true)).pinnedCount).toBe(2);
    await uploadVersion(target(), org.owner, asset.id, textFile("plan-v3.txt", "the third draft"));

    const listed = await listOf(org.owner, asset.id);
    expect(listed.pinnedCount).toBe(2);
    expect(listed.data.map((version) => [version.versionNumber, version.isPinned, version.keptUntil])).toEqual([
      [3, false, null],
      [2, true, null],
      [1, true, null],
    ]);
  });

  test("a restored version is not pinned, and a duplicate of the file has no pin", async () => {
    const { org, asset, first, second } = await twoVersions();
    await pinned(org.owner, asset.id, first, true);
    await pinned(org.owner, asset.id, second, true);

    const restored = await expectVersionResult(
      await api(target(), "POST", `${versionsPath(asset.id)}/${first}/restore`, {
        cookie: org.owner.cookie,
        body: { expectedCurrentVersionId: second },
      }),
      201,
    );
    expect(restored.version.isPinned).toBe(false);
    expect((await listOf(org.owner, asset.id)).pinnedCount).toBe(2);
    await pinned(org.owner, asset.id, restored.version.id, true);

    const res = await api(target(), "POST", `${ASSETS_PATH}/${asset.id}/duplicate`, { cookie: org.owner.cookie, body: {} });
    const copy = await json<FileAsset>(res, 201);
    const copied = await listOf(org.owner, copy.id);
    expect([copied.pinnedCount, copied.data.map((version) => version.isPinned)]).toEqual([0, [false]]);
  });
});
