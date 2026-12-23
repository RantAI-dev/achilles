// Version history of Drive files: the list, the restore of an older version and the download of one
// version, with the refusals of all three routes and what Trash does to the list. Runs under
// `drive.versions`. Setting a pin is not
// covered here. Written before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectCamelCaseKeys, expectErrorEnvelope, type ErrorEnvelope } from "./harness.ts";
import { api, json, person, type Person } from "./org-fixtures.ts";
import {
  downloadOf,
  expectVersionResult,
  getAsset,
  imageFile,
  openedLink,
  postVersion,
  putVersionThumbnail,
  startVersionUpload,
  stateOf,
  textFile,
  TIMESTAMP,
  uploadVersion,
  VERSION_KEYS,
  versionsPath,
  versionUploadBody,
  type FileVersion,
} from "./workspace-file-versions-fixtures.ts";
import { trashAsset } from "./workspace-fixtures.ts";
import {
  ASSETS_PATH,
  attachedFile,
  createAssetAs,
  currentVersionOf,
  editSpace,
  SPACES_PATH,
  freshOrg,
  grantGuestSpaceRelation,
  jpegBytes,
  ORG_QUOTA_LIMIT,
  putThumbnail,
  setOrgStorage,
  viewSpace,
  webpBytes,
  type FileAsset,
} from "./workspace-files-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

const AGE_MS = 30 * 86_400_000;
const PLAN_V1 = textFile("plan.txt", "the first draft of the plan");
const PLAN_V2 = textFile("plan-v2.csv", "item,cost\nbudget,400\n", "text/csv");
const PLAN_V3 = textFile("plan-v3.txt", "the third draft, shorter than the sheet");

type VersionPage = { data: FileVersion[]; nextCursor: string | null; pinnedCount: number; pinLimit: number };
type IssuedDownload = { url: string; expiresAt: string; filename: string; contentType: string; sizeBytes: number };

/** The field pointers of a 400 invalid_request, sorted. */
function fieldsOf(envelope: ErrorEnvelope): string[] {
  return (envelope.error.errors ?? []).map((error) => error.field).sort();
}

const numbersOf = (page: VersionPage) => page.data.map((version) => version.versionNumber);

/** A version as it reads once superseded: the age rule may act 30 days after `supersededAt`. */
function expectSuperseded(version: FileVersion): void {
  expect(version.isCurrent).toBe(false);
  expect(version.supersededAt).toMatch(TIMESTAMP);
  expect(version.keptUntil).toMatch(TIMESTAMP);
  expect(Date.parse(version.keptUntil as string) - Date.parse(version.supersededAt as string)).toBe(AGE_MS);
}

describeContract("drive.versions", (target) => {
  const listRaw = (caller: Person | undefined, assetId: string, query = "") =>
    api(target(), "GET", `${versionsPath(assetId)}${query}`, { cookie: caller?.cookie });

  const restoreRaw = (caller: Person | undefined, assetId: string, versionId: string, body: unknown) =>
    api(target(), "POST", `${versionsPath(assetId)}/${versionId}/restore`, { cookie: caller?.cookie, body });

  const downloadRaw = (caller: Person | undefined, assetId: string, versionId: string, query = "") =>
    api(target(), "GET", `${versionsPath(assetId)}/${versionId}/download${query}`, { cookie: caller?.cookie });

  /** The three routes with requests that pass the 400 checks. The ids need not exist. */
  function threeRoutes(caller: Person | undefined, assetId: string, versionId: string = crypto.randomUUID(), expected: string = crypto.randomUUID()) {
    return [
      () => listRaw(caller, assetId),
      () => restoreRaw(caller, assetId, versionId, { expectedCurrentVersionId: expected }),
      () => downloadRaw(caller, assetId, versionId),
    ];
  }

  /** A 200 page: its four fields, every field of each version, and no pin set yet. */
  async function pageOf(caller: Person, assetId: string, query = ""): Promise<VersionPage> {
    const page = await json<VersionPage>(await listRaw(caller, assetId, query), 200);
    expectCamelCaseKeys(page);
    expect(Object.keys(page).sort()).toEqual(["data", "nextCursor", "pinLimit", "pinnedCount"]);
    for (const version of page.data) {
      expect(Object.keys(version).sort()).toEqual(VERSION_KEYS);
      expect(version.createdAt).toMatch(TIMESTAMP);
    }
    expect([page.pinnedCount, page.pinLimit]).toEqual([0, 200]);
    return page;
  }

  async function restored(caller: Person, assetId: string, versionId: string, expected: string) {
    const res = await restoreRaw(caller, assetId, versionId, { expectedCurrentVersionId: expected });
    return expectVersionResult(res, 201);
  }

  /** A 200 download of one version, with the bytes its URL serves and the disposition signed into it. */
  async function versionDownload(caller: Person, assetId: string, versionId: string, query = "") {
    const res = await downloadRaw(caller, assetId, versionId, query);
    expect(res.headers.get("cache-control") ?? "").toContain("no-store");
    const issued = await json<IssuedDownload>(res, 200);
    expect(Object.keys(issued).sort()).toEqual(["contentType", "expiresAt", "filename", "sizeBytes", "url"]);
    expect(issued.expiresAt).toMatch(TIMESTAMP);
    const signed = new URL(issued.url).searchParams.get("response-content-disposition") ?? "";
    const file = await target().external(issued.url);
    expect(file.status).toBe(200);
    if (target().name === "server") {
      // The served header is not it: SeaweedFS ignores this override, AWS S3 honours it.
      expect(signed).toContain(`filename="${issued.filename}"`);
    }
    const bytes: Uint8Array = new Uint8Array(await file.arrayBuffer());
    return { ...issued, disposition: signed.split(";")[0], bytes };
  }

  async function ownedFile(inSpace?: typeof editSpace) {
    const org = await freshOrg(target());
    const space = inSpace === undefined ? undefined : await inSpace(target(), org.owner);
    const asset = await attachedFile(target(), org.owner, { ...PLAN_V1, spaceId: space?.id });
    return { org, space, asset, first: currentVersionOf(asset).id };
  }

  /** `plan.txt` at version 1 and `plan-v2.csv` at version 2, the current one. */
  async function twoVersions(inSpace?: typeof editSpace) {
    const file = await ownedFile(inSpace);
    const { version } = await uploadVersion(target(), file.org.owner, file.asset.id, PLAN_V2);
    return { ...file, second: version.id };
  }

  /** Everything a refused restore must leave as it was. */
  async function historyOf(owner: Person, assetId: string) {
    const { updatedAt, currentVersion } = await getAsset(target(), owner, assetId);
    const state = await stateOf(target(), owner.orgId, assetId);
    return { ...state, updatedAt, currentVersion, data: (await pageOf(owner, assetId)).data };
  }

  test("refusals: all three routes are 401 without a session, whatever the id, query and body", async () => {
    const { asset, first } = await ownedFile();

    for (const assetId of [asset.id, "not-a-uuid", crypto.randomUUID()]) {
      for (const send of [...threeRoutes(undefined, assetId, first), ...threeRoutes(undefined, assetId, "latest")]) {
        await expectErrorEnvelope(await send(), "unauthenticated");
      }
      await expectErrorEnvelope(await listRaw(undefined, assetId, "?limit=0&cursor=broken"), "unauthenticated");
      await expectErrorEnvelope(await restoreRaw(undefined, assetId, first, {}), "unauthenticated");
      await expectErrorEnvelope(await downloadRaw(undefined, assetId, first, "?variant=poster"), "unauthenticated");
    }
  });

  test("refusals: a malformed id, query or body is 400 before the file is looked up", async () => {
    const { org, asset } = await ownedFile();
    const space = await viewSpace(target(), org.owner);
    const readable = await attachedFile(target(), org.owner, { ...PLAN_V1, spaceId: space.id });
    const doc = await createAssetAs(target(), org.owner, { kind: "doc", title: "Plan" });
    const trashed = await attachedFile(target(), org.owner, PLAN_V1);
    await trashAsset(target(), trashed.id);
    const id = crypto.randomUUID();
    const before = await stateOf(target(), org.orgId, asset.id);
    const good = { expectedCurrentVersionId: id };

    // The owner; a member who is a viewer of one file and sees none of the others; an outsider.
    const outsider = await person(target(), "owner");
    for (const caller of [org.owner, org.member, outsider]) {
      for (const assetId of [asset.id, readable.id, doc.id, trashed.id, crypto.randomUUID()]) {
        const bad: [() => Promise<Response>, string[]?][] = [
          [() => listRaw(caller, assetId, "?limit=0"), ["/limit"]],
          [() => listRaw(caller, assetId, "?cursor=not-a-cursor"), ["/cursor"]],
          [() => restoreRaw(caller, assetId, "latest", good), ["/versionId"]],
          [() => restoreRaw(caller, assetId, id, {})],
          [() => restoreRaw(caller, assetId, id, { ...good, isPinned: true })],
          [() => restoreRaw(caller, assetId, id, { expectedCurrentVersionId: "latest" }), ["/expectedCurrentVersionId"]],
          [() => downloadRaw(caller, assetId, "latest"), ["/versionId"]],
          [() => downloadRaw(caller, assetId, id, "?variant=poster"), ["/variant"]],
          [() => downloadRaw(caller, assetId, id, "?disposition=download"), ["/disposition"]],
        ];
        for (const [send, fields] of bad) {
          const envelope = await expectErrorEnvelope(await send(), "invalid_request");
          if (fields !== undefined) expect(fieldsOf(envelope)).toEqual(fields);
        }
      }
      for (const send of threeRoutes(caller, "not-a-uuid")) {
        expect(fieldsOf(await expectErrorEnvelope(await send(), "invalid_request"))).toContain("/assetId");
      }
      const unparsed = await api(target(), "POST", `${versionsPath(asset.id)}/${id}/restore`, { cookie: caller.cookie, rawBody: "{" });
      await expectErrorEnvelope(unparsed, "invalid_request");
    }
    expect(await stateOf(target(), org.orgId, asset.id)).toEqual(before);
  });

  test("refusals: without access, as a guest or as a share-link reader every route is 404, also on a document and in Trash", async () => {
    const { org, asset, first, second } = await twoVersions();
    const reader = await person(target(), "member", org.orgId);
    const doc = await createAssetAs(target(), org.owner, { kind: "doc", title: "Plan" });
    const trashed = await attachedFile(target(), org.owner, PLAN_V1);
    for (const assetId of [asset.id, trashed.id]) {
      await openedLink(target(), org.owner, reader, assetId);
      await openedLink(target(), org.owner, org.guest, assetId, "members_and_guests");
    }
    await trashAsset(target(), trashed.id);
    const outsider = await person(target(), "owner");
    // Positive control: the routes answer for the owner.
    await pageOf(org.owner, asset.id);
    await versionDownload(org.owner, asset.id, first);
    const before = await historyOf(org.owner, asset.id);

    for (const caller of [org.member, reader, org.guest, outsider]) {
      for (const assetId of [asset.id, doc.id, trashed.id]) {
        for (const send of threeRoutes(caller, assetId, first, second)) await expectErrorEnvelope(await send(), "not_found");
      }
    }
    for (const send of threeRoutes(org.owner, crypto.randomUUID(), first, second)) await expectErrorEnvelope(await send(), "not_found");
    expect(await historyOf(org.owner, asset.id)).toEqual(before);
  });

  test("refusals: a viewer or commenter is 403, also on a document, in Trash and where the route would refuse anyway", async () => {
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
        // An old version, an unknown one, and the current one, which an editor could not restore.
        for (const versionId of [first, crypto.randomUUID(), second]) {
          for (const send of threeRoutes(caller, assetId, versionId, second)) {
            await expectErrorEnvelope(await send(), "permission_denied");
          }
        }
      }
    }
    expect(await historyOf(org.owner, asset.id)).toEqual(before);
  });

  test("refusals: for an editor a document is 409 conflict, also in Trash, and a trashed file is 409 asset_trashed", async () => {
    const { org, asset, first, second } = await twoVersions(editSpace);
    const doc = await createAssetAs(target(), org.owner, { kind: "doc", title: "Plan" });
    const trashedDoc = await createAssetAs(target(), org.owner, { kind: "doc", title: "Old plan" });
    await trashAsset(target(), trashedDoc.id);
    await trashAsset(target(), asset.id);
    const before = await stateOf(target(), org.orgId, asset.id);

    for (const assetId of [doc.id, trashedDoc.id]) {
      for (const send of threeRoutes(org.owner, assetId)) await expectErrorEnvelope(await send(), "conflict");
    }
    // In Trash the file wins over what the route would answer: an unknown version, the current one,
    // a stale expectation and a missing thumbnail.
    for (const caller of [org.owner, org.member]) {
      for (const versionId of [first, crypto.randomUUID(), second]) {
        for (const send of threeRoutes(caller, asset.id, versionId)) await expectErrorEnvelope(await send(), "asset_trashed");
      }
      await expectErrorEnvelope(await downloadRaw(caller, asset.id, first, "?variant=thumbnail"), "asset_trashed");
    }
    expect(await stateOf(target(), org.orgId, asset.id)).toEqual(before);
  });

  test("list: a file that never got a second version lists that one, as current", async () => {
    const { org, asset, first } = await ownedFile();

    const page = await pageOf(org.owner, asset.id);
    expect(page.nextCursor).toBeNull();
    expect(page.data).toEqual([
      {
        id: first,
        versionNumber: 1,
        filename: "plan.txt",
        contentType: "text/plain",
        sizeBytes: PLAN_V1.bytes.length,
        hasThumbnail: false,
        isPinned: false,
        isCurrent: true,
        restoredFromVersion: null,
        createdBy: asset.owner,
        createdAt: page.data[0]?.createdAt as string,
        supersededAt: null,
        keptUntil: null,
      },
    ]);
  });

  test("list: every field, newest first, with the author and 30 days from the moment a version was superseded", async () => {
    const { org, asset, first } = await ownedFile(editSpace);
    // More than the tolerance below apart, so a version's own upload time cannot pass for the moment it was superseded.
    await Bun.sleep(1_100);
    const second = (await uploadVersion(target(), org.member, asset.id, PLAN_V2)).version;
    await Bun.sleep(1_100);
    const third = (await uploadVersion(target(), org.owner, asset.id, PLAN_V3)).version;

    const page = await pageOf(org.member, asset.id);
    expect(page.nextCursor).toBeNull();
    const facts = (number: number, id: string, file: typeof PLAN_V1, createdBy: FileVersion["createdBy"]) => ({
      id,
      versionNumber: number,
      filename: file.filename,
      contentType: file.contentType,
      sizeBytes: file.bytes.length,
      hasThumbnail: false,
      isPinned: false,
      isCurrent: number === 3,
      restoredFromVersion: null,
      createdBy,
      createdAt: expect.any(String),
      supersededAt: number === 3 ? null : expect.any(String),
      keptUntil: number === 3 ? null : expect.any(String),
    });
    const member = { id: org.member.userId, displayName: second.createdBy?.displayName as string };
    expect(page.data).toEqual([facts(3, third.id, PLAN_V3, asset.owner), facts(2, second.id, PLAN_V2, member), facts(1, first, PLAN_V1, asset.owner)]);
    expect(second.createdBy?.displayName.length).toBeGreaterThan(0);
    const [newest, middle, oldest] = page.data as [FileVersion, FileVersion, FileVersion];
    for (const [old, next] of [
      [middle, newest],
      [oldest, middle],
    ] as const) {
      expectSuperseded(old);
      // Superseded when the next one was made, not when it was uploaded itself.
      expect(Math.abs(Date.parse(old.supersededAt as string) - Date.parse(next.createdAt))).toBeLessThan(1_000);
    }
  });

  test("list: pages by limit and cursor without a gap or a repeat, also when a version arrives between two pages", async () => {
    const { org, asset } = await twoVersions();
    for (const text of ["three", "four", "five"]) await uploadVersion(target(), org.owner, asset.id, textFile(`${text}.txt`, text));

    const exact = await pageOf(org.owner, asset.id, "?limit=5");
    expect([numbersOf(exact), exact.nextCursor]).toEqual([[5, 4, 3, 2, 1], null]);
    const one = await pageOf(org.owner, asset.id, "?limit=2");
    expect(numbersOf(one)).toEqual([5, 4]);
    expect(one.nextCursor).toBeString();

    await uploadVersion(target(), org.owner, asset.id, textFile("six.txt", "six"));
    const two = await pageOf(org.owner, asset.id, `?limit=2&cursor=${encodeURIComponent(one.nextCursor as string)}`);
    expect(numbersOf(two)).toEqual([3, 2]);
    const three = await pageOf(org.owner, asset.id, `?limit=2&cursor=${encodeURIComponent(two.nextCursor as string)}`);
    expect([numbersOf(three), three.nextCursor]).toEqual([[1], null]);
    expect(numbersOf(await pageOf(org.owner, asset.id, "?limit=1"))).toEqual([6]);
  });

  test("list: 50 versions without a limit, and a limit above 100 is lowered to 100", async () => {
    const { org, asset, first, second } = await twoVersions();
    // Restores make the history long with one request each: 101 versions, the most that stay.
    let current = second;
    for (let number = 3; number <= 101; number += 1) {
      current = (await restored(org.owner, asset.id, number % 2 === 0 ? second : first, current)).version.id;
    }
    const newestFirst = (count: number) => Array.from({ length: count }, (_, i) => 101 - i);

    const byDefault = await pageOf(org.owner, asset.id);
    expect(numbersOf(byDefault)).toEqual(newestFirst(50));
    expect(byDefault.nextCursor).toBeString();
    for (const limit of ["100", "101", "1000"]) {
      const page = await pageOf(org.owner, asset.id, `?limit=${limit}`);
      expect(numbersOf(page)).toEqual(newestFirst(100));
      const rest = await pageOf(org.owner, asset.id, `?cursor=${encodeURIComponent(page.nextCursor as string)}`);
      expect([numbersOf(rest), rest.nextCursor]).toEqual([[1], null]);
    }
  }, 60_000);

  test("list: a bad limit is 400 on /limit; a broken cursor or one of another file is 400 on /cursor", async () => {
    const { org, asset } = await twoVersions();
    const other = await attachedFile(target(), org.owner, PLAN_V1);
    await uploadVersion(target(), org.owner, other.id, PLAN_V2);
    const { nextCursor } = await pageOf(org.owner, other.id, "?limit=1");
    const foreign = encodeURIComponent(nextCursor as string);
    expect(numbersOf(await pageOf(org.owner, other.id, `?cursor=${foreign}`))).toEqual([1]);

    const refused: [string, string[]][] = [
      ["?limit=0", ["/limit"]],
      ["?limit=-1", ["/limit"]],
      ["?limit=ten", ["/limit"]],
      ["?cursor=not-a-cursor", ["/cursor"]],
      [`?cursor=${foreign}`, ["/cursor"]],
      ["?limit=0&cursor=not-a-cursor", ["/cursor", "/limit"]],
    ];
    for (const [query, fields] of refused) {
      expect(fieldsOf(await expectErrorEnvelope(await listRaw(org.owner, asset.id, query), "invalid_request"))).toEqual(fields);
    }
  });

  test("restore: 201 with every field; old bytes, name and thumbnail are back and nothing else of the file changes", async () => {
    const org = await freshOrg(target());
    const space = await editSpace(target(), org.owner);
    const attached = await imageFile(target(), org.owner, space.id);
    const first = currentVersionOf(attached).id;
    const picture = jpegBytes(800, 600);
    const thumbOne = webpBytes(200, 150);
    await json(await putVersionThumbnail(target(), org.owner, attached.id, first, thumbOne), 200);
    const newer = { filename: "site-plan-final.jpg", contentType: "image/jpeg", bytes: jpegBytes(640, 480) };
    const second = (await uploadVersion(target(), org.owner, attached.id, newer)).version.id;
    await json(await putVersionThumbnail(target(), org.owner, attached.id, second, webpBytes(160, 120)), 200);

    const before = await getAsset(target(), org.owner, attached.id);
    const [, source] = (await pageOf(org.owner, attached.id)).data;
    const storageOf = async () => json(await api(target(), "GET", "/v1/workspace/storage", { cookie: org.owner.cookie }), 200);
    const storage = await storageOf();
    const counted = (await stateOf(target(), org.orgId, attached.id)).storage;

    await Bun.sleep(5);
    const { asset, version } = await restored(org.member, attached.id, first, second);

    expect(version).toEqual({
      id: version.id,
      versionNumber: 3,
      filename: "site-plan.jpg",
      contentType: "image/jpeg",
      sizeBytes: picture.length,
      hasThumbnail: true,
      isPinned: false,
      isCurrent: true,
      restoredFromVersion: 1,
      createdBy: { id: org.member.userId, displayName: expect.any(String) },
      createdAt: version.createdAt,
      supersededAt: null,
      keptUntil: null,
    });
    expect([first, second]).not.toContain(version.id);
    expect([asset.id, asset.title, asset.owner, asset.space, asset.createdAt]).toEqual([before.id, before.title, before.owner, before.space, before.createdAt]);
    expect(Date.parse(asset.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));
    const current = { id: version.id, versionNumber: 3, filename: "site-plan.jpg", contentType: "image/jpeg", sizeBytes: picture.length, hasThumbnail: true };
    expect(currentVersionOf(asset)).toEqual(current);
    const read: FileAsset = await getAsset(target(), org.owner, asset.id);
    expect(currentVersionOf(read)).toEqual(current);
    expect(read.updatedAt).toBe(asset.updatedAt);

    const downloaded = await downloadOf(target(), org.owner, asset.id);
    expect([downloaded.filename, downloaded.bytes]).toEqual(["site-plan.jpg", picture]);
    expect((await downloadOf(target(), org.owner, asset.id, "thumbnail")).bytes).toEqual(thumbOne);

    const { data } = await pageOf(org.owner, asset.id);
    expect(data.map((row) => row.id)).toEqual([version.id, second, first]);
    expect(data[0]).toEqual(version);
    expectSuperseded(data[1] as FileVersion);
    expect(data[2]).toEqual(source as FileVersion);
    expect(await storageOf()).toEqual(storage);
    expect((await stateOf(target(), org.orgId, asset.id)).storage).toEqual(counted);
  });

  test("restore: a restored version names the number it was restored from", async () => {
    const { org, asset, first, second } = await twoVersions();

    const third = (await restored(org.owner, asset.id, first, second)).version;
    expect([third.versionNumber, third.restoredFromVersion, third.contentType]).toEqual([3, 1, "text/plain"]);
    // Version 1 holds the same bytes as the current one, and is still not the current one.
    const fourth = (await restored(org.owner, asset.id, first, third.id)).version;
    expect([fourth.versionNumber, fourth.restoredFromVersion]).toEqual([4, 1]);
    const fifth = (await restored(org.owner, asset.id, third.id, fourth.id)).version;
    expect([fifth.versionNumber, fifth.restoredFromVersion, fifth.filename]).toEqual([5, 3, "plan.txt"]);

    const { data } = await pageOf(org.owner, asset.id);
    expect(data.map((row) => row.restoredFromVersion)).toEqual([3, 1, 1, null, null]);
    expect((await downloadOf(target(), org.owner, asset.id)).bytes).toEqual(PLAN_V1.bytes);
  });

  test("restore: a full organization restores all the same", async () => {
    const { org, asset, first, second } = await twoVersions();
    await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT + 1_000, 0, 0);
    const { storage } = await stateOf(target(), org.orgId, asset.id);

    await restored(org.owner, asset.id, first, second);
    expect((await stateOf(target(), org.orgId, asset.id)).storage).toEqual(storage);
  });

  test("restore: the current one and a stale expectation are 409, another or unknown version 404, and nothing changes", async () => {
    const { org, asset, first, second } = await twoVersions();
    const other = await attachedFile(target(), org.owner, PLAN_V3);
    const before = await historyOf(org.owner, asset.id);

    const refused: [string, string, "conflict" | "not_found"][] = [
      [second, second, "conflict"],
      [first, first, "conflict"],
      [first, crypto.randomUUID(), "conflict"],
      [currentVersionOf(other).id, second, "not_found"],
      [crypto.randomUUID(), second, "not_found"],
    ];
    for (const [versionId, expectedCurrentVersionId, code] of refused) {
      await expectErrorEnvelope(await restoreRaw(org.owner, asset.id, versionId, { expectedCurrentVersionId }), code);
    }
    expect(await historyOf(org.owner, asset.id)).toEqual(before);

    // The same restore sent again after a lost answer makes no second version.
    await restored(org.owner, asset.id, first, second);
    const once = await historyOf(org.owner, asset.id);
    await expectErrorEnvelope(await restoreRaw(org.owner, asset.id, first, { expectedCurrentVersionId: second }), "conflict");
    expect(await historyOf(org.owner, asset.id)).toEqual(once);
  });

  test("restore: two editors at once with the same expectation get one 201 and one 409", async () => {
    const { org, asset, first, second } = await twoVersions(editSpace);
    const third = (await uploadVersion(target(), org.owner, asset.id, PLAN_V3)).version.id;
    const body = { expectedCurrentVersionId: third };

    const results = await Promise.all([restoreRaw(org.owner, asset.id, first, body), restoreRaw(org.member, asset.id, second, body)]);
    expect(results.map((res) => res.status).sort()).toEqual([201, 409]);
    const [won, lost] = results[0]?.status === 201 ? results : [results[1], results[0]];
    await expectErrorEnvelope(lost as Response, "conflict");
    const { version } = await expectVersionResult(won as Response, 201);

    const { data } = await pageOf(org.owner, asset.id);
    expect(data.map((row) => row.versionNumber)).toEqual([4, 3, 2, 1]);
    expect(data[0]).toEqual(version);
    const source = version.restoredFromVersion === 1 ? PLAN_V1 : PLAN_V2;
    expect((await downloadOf(target(), org.owner, asset.id)).bytes).toEqual(source.bytes);
  });

  test("download: each version has its own bytes and name, also when two share the bytes; the file keeps the current ones", async () => {
    const { org, asset, first, second } = await twoVersions(editSpace);
    const renamed = { ...PLAN_V1, filename: "plan-final.txt" };
    const third = (await uploadVersion(target(), org.owner, asset.id, renamed)).version.id;

    for (const [versionId, file] of [[first, PLAN_V1], [second, PLAN_V2], [third, renamed]] as const) {
      const downloaded = await versionDownload(org.member, asset.id, versionId);
      expect([downloaded.filename, downloaded.contentType, downloaded.sizeBytes]).toEqual([file.filename, file.contentType, file.bytes.length]);
      expect(downloaded.bytes).toEqual(file.bytes);
      expect(downloaded.disposition).toBe("attachment");
    }
    const own = await downloadOf(target(), org.owner, asset.id);
    expect([own.filename, own.bytes]).toEqual(["plan-final.txt", PLAN_V1.bytes]);
  });

  test("download: an old picture and its thumbnail in both dispositions; 404 for a version without a thumbnail", async () => {
    const org = await freshOrg(target());
    const attached = await imageFile(target(), org.owner);
    const first = currentVersionOf(attached).id;
    const thumbOne = webpBytes(200, 150);
    await json(await putVersionThumbnail(target(), org.owner, attached.id, first, thumbOne), 200);
    const newer = { filename: "site-plan-final.jpg", contentType: "image/jpeg", bytes: jpegBytes(640, 480) };
    const second = (await uploadVersion(target(), org.owner, attached.id, newer)).version.id;

    for (const [query, disposition] of [
      ["", "attachment"],
      ["?variant=file&disposition=attachment", "attachment"],
      ["?disposition=inline", "inline"],
    ] as const) {
      const file = await versionDownload(org.owner, attached.id, first, query);
      expect([file.filename, file.contentType, file.disposition]).toEqual(["site-plan.jpg", "image/jpeg", disposition]);
      expect(file.bytes).toEqual(jpegBytes(800, 600));
    }
    for (const [query, disposition] of [["?variant=thumbnail", "attachment"], ["?variant=thumbnail&disposition=inline", "inline"]] as const) {
      const thumbnail = await versionDownload(org.owner, attached.id, first, query);
      expect([thumbnail.filename, thumbnail.contentType, thumbnail.disposition]).toEqual(["thumbnail.webp", "image/webp", disposition]);
      expect([thumbnail.sizeBytes, thumbnail.bytes]).toEqual([thumbOne.length, thumbOne]);
    }
    expect((await versionDownload(org.owner, attached.id, second)).bytes).toEqual(newer.bytes);
    await expectErrorEnvelope(await downloadRaw(org.owner, attached.id, second, "?variant=thumbnail"), "not_found");

    const other = await imageFile(target(), org.owner);
    await json(await putThumbnail(target(), org.owner, other.id, jpegBytes(100, 80), "image/jpeg"), 200);
    const asJpeg = await versionDownload(org.owner, other.id, currentVersionOf(other).id, "?variant=thumbnail");
    expect([asJpeg.filename, asJpeg.bytes]).toEqual(["thumbnail.jpg", jpegBytes(100, 80)]);
  });

  test("download: a version of another file and an unknown one are 404", async () => {
    const { org, asset } = await ownedFile();
    const other = await imageFile(target(), org.owner);
    const foreign = currentVersionOf(other).id;
    await json(await putVersionThumbnail(target(), org.owner, other.id, foreign, webpBytes(100, 80)), 200);

    for (const versionId of [foreign, crypto.randomUUID()]) {
      for (const query of ["", "?variant=thumbnail"]) {
        await expectErrorEnvelope(await downloadRaw(org.owner, asset.id, versionId, query), "not_found");
      }
    }
  });

  test("trash: a restore from Trash keeps the whole list, and a purge ends all three routes with 404", async () => {
    const { org, asset, first, second } = await twoVersions();
    const third = (await restored(org.owner, asset.id, first, second)).version.id;
    const { data } = await pageOf(org.owner, asset.id);
    const own = (action: string) => api(target(), "POST", `${ASSETS_PATH}/${asset.id}/${action}`, { cookie: org.owner.cookie });

    await json(await own("trash"), 200);
    await json(await own("restore"), 200);
    expect((await pageOf(org.owner, asset.id)).data).toEqual(data);
    expect((await versionDownload(org.owner, asset.id, second)).bytes).toEqual(PLAN_V2.bytes);

    await json(await own("trash"), 200);
    const purged = await api(target(), "DELETE", `${ASSETS_PATH}/${asset.id}`, { cookie: org.owner.cookie });
    expect(purged.status).toBe(204);
    for (const send of threeRoutes(org.owner, asset.id, second, third)) await expectErrorEnvelope(await send(), "not_found");
  });

  test("refusals: the owner of a file in a Space that became view-only is 403 on all six version routes", async () => {
    const org = await freshOrg(target());
    const space = await editSpace(target(), org.owner);
    const asset = await attachedFile(target(), org.member, { ...PLAN_V1, spaceId: space.id });
    const first = currentVersionOf(asset).id;
    const second = (await uploadVersion(target(), org.member, asset.id, PLAN_V2)).version.id;
    const res = await api(target(), "PATCH", `${SPACES_PATH}/${space.id}`, { cookie: org.owner.cookie, body: { defaultAccess: "view" } });
    await json(res, 200);
    const read = await api(target(), "GET", `${ASSETS_PATH}/${asset.id}`, { cookie: org.member.cookie });
    const { access } = await json<{ access: { role: string; canRename: boolean } }>(read, 200);
    expect(access).toMatchObject({ role: "owner", canRename: false });
    const before = await stateOf(target(), org.orgId, asset.id);

    const sixRoutes = (caller: Person) => [
      ...threeRoutes(caller, asset.id, first, second),
      () => startVersionUpload(target(), caller, asset.id, versionUploadBody(PLAN_V2)),
      () => postVersion(target(), caller, asset.id, { blobId: crypto.randomUUID() }),
      () => api(target(), "PATCH", `${versionsPath(asset.id)}/${first}`, { cookie: caller.cookie, body: { isPinned: true } }),
    ];
    // The route answers for an editor of the Space.
    expect((await listRaw(org.owner, asset.id)).status).toBe(200);
    for (const send of sixRoutes(org.member)) await expectErrorEnvelope(await send(), "permission_denied");
    const outsider = await person(target(), "owner");
    for (const caller of [org.guest, outsider]) {
      for (const send of sixRoutes(caller)) await expectErrorEnvelope(await send(), "not_found");
    }
    expect(await stateOf(target(), org.orgId, asset.id)).toEqual(before);
  });
});
