// Version history of Drive files. The thumbnail rule runs on both targets: a picture is sent with
// `versionId`, the version the browser drew it from, and lands only while that version is the
// current one. The upload of a new version runs under `drive.versions`, on the server only until the
// demo door has the module. Written before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope, type ContractTarget, type ErrorEnvelope } from "./harness.ts";
import { api, json, person, type Person } from "./org-fixtures.ts";
import {
  downloadOf,
  expectVersionResult,
  getAsset,
  imageFile,
  linkDownloadOf,
  openedLink,
  postVersion,
  putVersionThumbnail,
  readyVersionBlob,
  startedVersionUpload,
  startVersionUpload,
  stateOf,
  textFile,
  TIMESTAMP,
  uploadVersion,
  versionUploadBody,
} from "./workspace-file-versions-fixtures.ts";
import { trashAsset } from "./workspace-fixtures.ts";
import {
  ASSETS_PATH,
  assetCurrentVersionId,
  attachedFile,
  completeBlob,
  createAssetAs,
  currentVersionOf,
  editSpace,
  expectCreatedUpload,
  fileVersionCreatedAudit,
  fileVersionsOf,
  freshOrg,
  grantGuestSpaceRelation,
  hasThumbnailOf,
  initUpload,
  jpegBytes,
  ORG_QUOTA_LIMIT,
  orgStorage,
  pngBytes,
  putBytes,
  readyPlainBlob,
  refsRow,
  reservationSize,
  setOrgStorage,
  thumbnailBlobCount,
  thumbnailReservationCount,
  viewSpace,
  webpBytes,
  type FileAsset,
} from "./workspace-files-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

const thumb = webpBytes(320, 240);

/** The PUT is 409 `conflict` and leaves no picture, no reservation and no thumbnail on the file. */
async function expectRefusedAndNothingStored(target: ContractTarget, caller: Person, assetId: string, versionId: string): Promise<void> {
  const before = await thumbnailBlobCount(target, caller.orgId);
  await expectErrorEnvelope(await putVersionThumbnail(target, caller, assetId, versionId, thumb), "conflict");
  expect(await thumbnailBlobCount(target, caller.orgId)).toBe(before);
  expect(await thumbnailReservationCount(target, caller.orgId)).toBe(0);
  const [version] = await fileVersionsOf(target, caller.orgId, assetId);
  expect(version?.thumbnailBlobId).toBeNull();
}

/** The PUT is 200 and version 1 has a thumbnail. */
async function expectAccepted(target: ContractTarget, caller: Person, assetId: string, versionId: string | undefined): Promise<void> {
  const res = await putVersionThumbnail(target, caller, assetId, versionId, thumb);
  expect(hasThumbnailOf(await json<FileAsset>(res, 200))).toBe(true);
  const [version] = await fileVersionsOf(target, caller.orgId, assetId);
  expect(version?.thumbnailBlobId).toBeString();
}

describeContract("workspace", (target) => {
  test("thumbnail: with the current version's id it lands on that version, with any other id it is 409", async () => {
    const org = await freshOrg(target());
    const asset = await imageFile(target(), org.owner);
    const other = await imageFile(target(), org.owner);

    await expectRefusedAndNothingStored(target(), org.owner, asset.id, crypto.randomUUID());
    // A version that exists, of another file.
    await expectRefusedAndNothingStored(target(), org.owner, asset.id, currentVersionOf(other).id);
    await expectAccepted(target(), org.owner, asset.id, currentVersionOf(asset).id);
  });

  test("thumbnail: without a versionId it is accepted while the file is at version 1", async () => {
    const org = await freshOrg(target());
    const asset = await imageFile(target(), org.owner);

    await expectRefusedAndNothingStored(target(), org.owner, asset.id, crypto.randomUUID());
    await expectAccepted(target(), org.owner, asset.id, undefined);
  });

  test("thumbnail: a malformed versionId is 400 invalid_request on /versionId", async () => {
    const org = await freshOrg(target());
    const asset = await imageFile(target(), org.owner);
    const before = await thumbnailBlobCount(target(), org.orgId);

    for (const versionId of ["latest", crypto.randomUUID().slice(0, -1)]) {
      const res = await putVersionThumbnail(target(), org.owner, asset.id, versionId, thumb);
      const envelope = await expectErrorEnvelope(res, "invalid_request");
      expect((envelope.error.errors ?? []).map((error) => error.field)).toContain("/versionId");
    }
    expect(await thumbnailBlobCount(target(), org.orgId)).toBe(before);
  });

  test("thumbnail: a malformed versionId is 400 before the file is looked up, for everybody", async () => {
    const org = await freshOrg(target());
    const space = await viewSpace(target(), org.owner);
    const shared = await imageFile(target(), org.owner, space.id);
    const unseen = await imageFile(target(), org.owner);

    for (const assetId of [shared.id, unseen.id, crypto.randomUUID()]) {
      const res = await putVersionThumbnail(target(), org.member, assetId, "latest", thumb);
      await expectErrorEnvelope(res, "invalid_request");
    }
  });

  test("thumbnail: the version is judged before the body, which would be refused by itself", async () => {
    const org = await freshOrg(target());
    const asset = await imageFile(target(), org.owner);
    const noPicture = new TextEncoder().encode("not a picture");
    const tooLarge = new Uint8Array(262_145);

    for (const [body, refusal] of [[noPicture, "invalid_request"], [tooLarge, "payload_too_large"]] as const) {
      const stale = await putVersionThumbnail(target(), org.owner, asset.id, crypto.randomUUID(), body);
      await expectErrorEnvelope(stale, "conflict");
      const current = await putVersionThumbnail(target(), org.owner, asset.id, currentVersionOf(asset).id, body);
      await expectErrorEnvelope(current, refusal);
    }
  });

  test("thumbnail: a viewer is 403 whatever versionId they send, where the owner gets the version answer", async () => {
    const org = await freshOrg(target());
    const space = await viewSpace(target(), org.owner);
    const asset = await imageFile(target(), org.owner, space.id);

    for (const versionId of [undefined, currentVersionOf(asset).id, crypto.randomUUID()]) {
      const res = await putVersionThumbnail(target(), org.member, asset.id, versionId, thumb);
      await expectErrorEnvelope(res, "permission_denied");
    }
    await expectRefusedAndNothingStored(target(), org.owner, asset.id, crypto.randomUUID());
  });

  test("thumbnail: a person without access is 404 whatever versionId they send, where the owner gets the version answer", async () => {
    const org = await freshOrg(target());
    const asset = await imageFile(target(), org.owner);

    for (const versionId of [undefined, currentVersionOf(asset).id, crypto.randomUUID()]) {
      const res = await putVersionThumbnail(target(), org.member, asset.id, versionId, thumb);
      await expectErrorEnvelope(res, "not_found");
    }
    await expectRefusedAndNothingStored(target(), org.owner, asset.id, crypto.randomUUID());
  });
});

const DAY_MS = 86_400_000;
const PLAN_V1 = textFile("plan.txt", "the first draft of the plan");
const PLAN_V2 = textFile("plan-v2.txt", "the second draft, with the budget added");

/** The field pointers of a 400 invalid_request, such as "/blobId". */
function fieldsOf(envelope: ErrorEnvelope): string[] {
  return (envelope.error.errors ?? []).map((error) => error.field);
}

describeContract("drive.versions", (target) => {
  /** A fresh org whose owner has one text file at version 1 in My Drive, with `member` added by `inSpace`. */
  async function ownedFile(inSpace?: typeof editSpace) {
    const org = await freshOrg(target());
    const space = inSpace === undefined ? undefined : await inSpace(target(), org.owner);
    const asset = await attachedFile(target(), org.owner, { ...PLAN_V1, spaceId: space?.id });
    return { org, space, asset };
  }

  /** Both routes, as `caller`, with bodies that pass the 400 checks. `blobId` need not exist. */
  function bothRoutes(caller: Person | undefined, assetId: string, blobId: string = crypto.randomUUID()) {
    return [
      () => startVersionUpload(target(), caller, assetId, versionUploadBody(PLAN_V2)),
      () => postVersion(target(), caller, assetId, { blobId }),
    ];
  }

  test("refusals: both routes are 401 without a session, whatever the id and body", async () => {
    const { org, asset } = await ownedFile();
    await startedVersionUpload(target(), org.owner, asset.id, PLAN_V2);

    for (const assetId of [asset.id, "not-a-uuid", crypto.randomUUID()]) {
      for (const send of bothRoutes(undefined, assetId)) await expectErrorEnvelope(await send(), "unauthenticated");
      await expectErrorEnvelope(await startVersionUpload(target(), undefined, assetId, {}), "unauthenticated");
      await expectErrorEnvelope(await postVersion(target(), undefined, assetId, {}), "unauthenticated");
    }
  });

  test("refusals: a malformed id or body is 400, also from a person who cannot see the file", async () => {
    const { org, asset } = await ownedFile();
    const before = await stateOf(target(), org.orgId, asset.id);
    const good = versionUploadBody(PLAN_V2);
    const badUploads: [Record<string, unknown>, string?][] = [
      [{}],
      [{ ...good, extra: true }],
      [{ ...good, filename: "" }, "/filename"],
      [{ ...good, filename: "a/b.txt" }, "/filename"],
      [{ ...good, contentType: "text" }, "/contentType"],
      [{ ...good, sha256: "abc" }, "/sha256"],
      [{ ...good, sizeBytes: -1 }, "/sizeBytes"],
    ];
    const badPosts: [Record<string, unknown>, string?][] = [
      [{}],
      [{ blobId: "latest" }, "/blobId"],
      [{ blobId: crypto.randomUUID(), title: "New title" }],
    ];

    for (const caller of [org.owner, org.member]) {
      for (const [bodies, send] of [
        [badUploads, startVersionUpload],
        [badPosts, postVersion],
      ] as const) {
        for (const [body, field] of bodies) {
          const envelope = await expectErrorEnvelope(await send(target(), caller, asset.id, body), "invalid_request");
          if (field !== undefined) expect(fieldsOf(envelope)).toContain(field);
        }
      }
      for (const send of bothRoutes(caller, "not-a-uuid")) {
        expect(fieldsOf(await expectErrorEnvelope(await send(), "invalid_request"))).toContain("/assetId");
      }
    }
    expect(await stateOf(target(), org.orgId, asset.id)).toEqual(before);
  });

  test("upload start: a size above the upload limit is 413 and reserves nothing, the limit itself is accepted", async () => {
    const { org, asset } = await ownedFile();
    const max = 26_214_400;
    const body = versionUploadBody(PLAN_V2);

    await expectErrorEnvelope(await startVersionUpload(target(), org.owner, asset.id, { ...body, sizeBytes: max + 1 }), "payload_too_large");
    expect((await orgStorage(target(), org.orgId)).reservedBytes).toBe(0);
    expect((await startVersionUpload(target(), org.owner, asset.id, { ...body, sizeBytes: max })).status).toBe(201);
    expect((await orgStorage(target(), org.orgId)).reservedBytes).toBe(max);
  });

  test("refusals: a person without access, a guest and a share-link reader are 404 and reserve nothing", async () => {
    const { org, asset } = await ownedFile();
    const reader = await person(target(), "member", org.orgId);
    await openedLink(target(), org.owner, reader, asset.id);
    await openedLink(target(), org.owner, org.guest, asset.id, "members_and_guests");
    const outsider = await person(target(), "owner");
    // Positive control: the route answers for the owner.
    await startedVersionUpload(target(), org.owner, asset.id, PLAN_V2);
    const before = await stateOf(target(), org.orgId, asset.id);

    for (const caller of [org.member, reader, org.guest, outsider]) {
      for (const send of bothRoutes(caller, asset.id)) await expectErrorEnvelope(await send(), "not_found");
    }
    for (const send of bothRoutes(org.owner, crypto.randomUUID())) await expectErrorEnvelope(await send(), "not_found");
    expect(await stateOf(target(), org.orgId, asset.id)).toEqual(before);
  });

  test("refusals: a viewer is 403 on a file, a document and a trashed file, and so is a guest viewer", async () => {
    const { org, space, asset } = await ownedFile(viewSpace);
    const doc = await createAssetAs(target(), org.owner, { kind: "doc", title: "Plan", spaceId: space?.id });
    const trashed = await attachedFile(target(), org.owner, { ...PLAN_V1, spaceId: space?.id });
    await trashAsset(target(), trashed.id);
    await grantGuestSpaceRelation(target(), org.orgId, space?.id as string, org.guest.userId, "viewer");
    const before = await stateOf(target(), org.orgId, asset.id);

    for (const caller of [org.member, org.guest]) {
      for (const assetId of [asset.id, doc.id, trashed.id]) {
        for (const send of bothRoutes(caller, assetId)) await expectErrorEnvelope(await send(), "permission_denied");
      }
    }
    expect(await stateOf(target(), org.orgId, asset.id)).toEqual(before);
  });

  test("refusals: for an editor a document is 409 conflict, also in Trash, and a trashed file is 409 asset_trashed", async () => {
    const { org, asset } = await ownedFile();
    const doc = await createAssetAs(target(), org.owner, { kind: "doc", title: "Plan" });
    const trashedDoc = await createAssetAs(target(), org.owner, { kind: "doc", title: "Old plan" });
    await trashAsset(target(), trashedDoc.id);
    await trashAsset(target(), asset.id);
    const before = await stateOf(target(), org.orgId, asset.id);

    for (const assetId of [doc.id, trashedDoc.id]) {
      for (const send of bothRoutes(org.owner, assetId)) await expectErrorEnvelope(await send(), "conflict");
    }
    for (const send of bothRoutes(org.owner, asset.id)) await expectErrorEnvelope(await send(), "asset_trashed");
    expect(await stateOf(target(), org.orgId, asset.id)).toEqual(before);
  });

  test("upload start: an editor gets the 201 of a Drive upload with the size reserved, and the file is unchanged", async () => {
    const { org, asset } = await ownedFile(editSpace);
    const before = await stateOf(target(), org.orgId, asset.id);
    const { updatedAt } = await getAsset(target(), org.owner, asset.id);

    const res = await startVersionUpload(target(), org.member, asset.id, versionUploadBody(PLAN_V2));
    expect(res.headers.get("cache-control") ?? "").toContain("no-store");
    const created = await expectCreatedUpload(target(), res, org.orgId);
    expect(created.blob.filename).toBe(PLAN_V2.filename);
    expect(created.blob.contentType).toBe("text/plain");
    expect(created.blob.sizeBytes).toBe(PLAN_V2.bytes.length);
    expect(await reservationSize(target(), org.orgId, created.blob.id)).toBe(PLAN_V2.bytes.length);
    const after = await stateOf(target(), org.orgId, asset.id);
    expect(after).toEqual({ ...before, storage: { ...before.storage, reservedBytes: PLAN_V2.bytes.length } });
    expect((await getAsset(target(), org.owner, asset.id)).updatedAt).toBe(updatedAt);

    for (const extra of [{ assetId: asset.id }, { spaceId: crypto.randomUUID() }]) {
      const body = { ...versionUploadBody(PLAN_V2), ...extra };
      await expectErrorEnvelope(await startVersionUpload(target(), org.member, asset.id, body), "invalid_request");
    }
    // The Drive upload route keeps refusing a file as its target.
    await expectErrorEnvelope(await initUpload(target(), org.owner, { ...PLAN_V2, assetId: asset.id }), "conflict");
    expect(await stateOf(target(), org.orgId, asset.id)).toEqual(after);
  });

  test("upload start: a full organization is 409 workspace_storage_limit_reached and keeps the current version", async () => {
    const { org, asset } = await ownedFile();
    await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT - PLAN_V2.bytes.length + 1, 0, 0);
    const before = await stateOf(target(), org.orgId, asset.id);

    const res = await startVersionUpload(target(), org.owner, asset.id, versionUploadBody(PLAN_V2));
    await expectErrorEnvelope(res, "workspace_storage_limit_reached");
    expect(await stateOf(target(), org.orgId, asset.id)).toEqual(before);
  });

  test("new version: 201 with every field; the file keeps its identity and the download gives the new bytes and name", async () => {
    const org = await freshOrg(target());
    const space = await editSpace(target(), org.owner);
    const attached = await attachedFile(target(), org.owner, { ...PLAN_V1, title: "Launch plan", spaceId: space.id });
    const before = await getAsset(target(), org.owner, attached.id);
    const [first] = await fileVersionsOf(target(), org.orgId, attached.id);

    const { asset, version, blobId } = await uploadVersion(target(), org.member, attached.id, PLAN_V2);

    expect(version).toEqual({
      id: version.id,
      versionNumber: 2,
      filename: "plan-v2.txt",
      contentType: "text/plain",
      sizeBytes: PLAN_V2.bytes.length,
      hasThumbnail: false,
      isPinned: false,
      isCurrent: true,
      restoredFromVersion: null,
      createdBy: { id: org.member.userId, displayName: expect.any(String) },
      createdAt: version.createdAt,
      supersededAt: null,
      keptUntil: null,
    });
    expect(version.createdBy?.displayName.length).toBeGreaterThan(0);
    expect([asset.id, asset.title, asset.owner, asset.space]).toEqual([before.id, "Launch plan", before.owner, before.space]);
    expect(asset.createdAt).toBe(before.createdAt);
    expect(Date.parse(asset.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));
    const current = {
      id: version.id,
      versionNumber: 2,
      filename: "plan-v2.txt",
      contentType: "text/plain",
      sizeBytes: PLAN_V2.bytes.length,
      hasThumbnail: false,
    };
    expect(currentVersionOf(asset)).toEqual(current);
    const read = await getAsset(target(), org.owner, asset.id);
    expect(currentVersionOf(read)).toEqual(current);
    expect(read.updatedAt).toBe(asset.updatedAt);

    const rows = await fileVersionsOf(target(), org.orgId, asset.id);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(first);
    expect(rows[1]).toEqual({ id: version.id, versionNumber: 2, blobId, thumbnailBlobId: null, isPinned: false, createdBy: org.member.userId });
    expect(await assetCurrentVersionId(target(), asset.id)).toBe(version.id);
    expect(await reservationSize(target(), org.orgId, blobId)).toBeNull();
    expect(await refsRow(target(), org.orgId, blobId)).toEqual({ sizeBytes: PLAN_V2.bytes.length, liveRefCount: 1, trashedRefCount: 0 });
    expect(await orgStorage(target(), org.orgId)).toEqual({
      activeBlobBytes: PLAN_V1.bytes.length + PLAN_V2.bytes.length,
      trashedBlobBytes: 0,
      reservedBytes: 0,
    });
    const audit = await fileVersionCreatedAudit(target(), org.orgId);
    expect(audit).toHaveLength(2);
    expect(audit[1]).toEqual({ blobId, versionNumber: "2", sizeBytes: String(PLAN_V2.bytes.length) });

    const downloaded = await downloadOf(target(), org.owner, asset.id);
    expect(downloaded.filename).toBe("plan-v2.txt");
    expect(downloaded.sizeBytes).toBe(PLAN_V2.bytes.length);
    expect(downloaded.bytes).toEqual(PLAN_V2.bytes);
  });

  test("new version: an open share link gives the new bytes and name", async () => {
    const { org, asset } = await ownedFile();
    const token = await openedLink(target(), org.owner, org.member, asset.id);

    await uploadVersion(target(), org.owner, asset.id, PLAN_V2);

    const downloaded = await linkDownloadOf(target(), org.member, token);
    expect(downloaded.filename).toBe("plan-v2.txt");
    expect(downloaded.bytes).toEqual(PLAN_V2.bytes);
  });

  test("new version of a picture: its thumbnail keeps the name thumbnail.webp, and bytes equal to a thumbnail are counted", async () => {
    const org = await freshOrg(target());
    const attached = await imageFile(target(), org.owner);
    const thumbOne = webpBytes(200, 150);
    await json(await putVersionThumbnail(target(), org.owner, attached.id, currentVersionOf(attached).id, thumbOne), 200);

    const picture = { filename: "site-plan-final.jpg", contentType: "image/jpeg", bytes: jpegBytes(640, 480) };
    const { asset, version } = await uploadVersion(target(), org.owner, attached.id, picture);
    expect(version.hasThumbnail).toBe(false);
    expect(currentVersionOf(asset).hasThumbnail).toBe(false);
    const res = await api(target(), "GET", `${ASSETS_PATH}/${asset.id}/download?variant=thumbnail`, { cookie: org.owner.cookie });
    await expectErrorEnvelope(res, "not_found");

    const thumbTwo = webpBytes(160, 120);
    await json(await putVersionThumbnail(target(), org.owner, asset.id, version.id, thumbTwo), 200);
    const thumbnail = await downloadOf(target(), org.owner, asset.id, "thumbnail");
    expect(thumbnail.filename).toBe("thumbnail.webp");
    expect(thumbnail.bytes).toEqual(thumbTwo);
    expect((await downloadOf(target(), org.owner, asset.id)).filename).toBe("site-plan-final.jpg");

    const before = await orgStorage(target(), org.orgId);
    const asThumbnail = { filename: "preview.webp", contentType: "image/webp", bytes: thumbOne };
    const third = await uploadVersion(target(), org.owner, asset.id, asThumbnail);
    expect((await orgStorage(target(), org.orgId)).activeBlobBytes).toBe(before.activeBlobBytes + thumbOne.length);
    expect((await fileVersionsOf(target(), org.orgId, asset.id))[2]?.blobId).toBe(third.blobId);
  });

  test("new version: an unknown or another person's blob is 404, a pending one 409, and nothing changes", async () => {
    const { org, asset } = await ownedFile(editSpace);
    const theirs = await readyVersionBlob(target(), org.member, asset.id, PLAN_V2);
    const late = textFile("late.txt", "not sent yet");
    const pending = await startedVersionUpload(target(), org.owner, asset.id, late);
    const before = await stateOf(target(), org.orgId, asset.id);

    for (const blobId of [theirs, crypto.randomUUID()]) {
      await expectErrorEnvelope(await postVersion(target(), org.owner, asset.id, { blobId }), "not_found");
    }
    await expectErrorEnvelope(await postVersion(target(), org.owner, asset.id, { blobId: pending.blob.id }), "conflict");
    expect(await stateOf(target(), org.orgId, asset.id)).toEqual(before);
    expect(await reservationSize(target(), org.orgId, theirs)).toBe(PLAN_V2.bytes.length);

    // Both blobs were fine: their uploader, and the finished upload, make versions.
    await expectVersionResult(await postVersion(target(), org.member, asset.id, { blobId: theirs }), 201);
    await putBytes(pending, late.bytes, target());
    await completeBlob(target(), org.owner, pending.blob.id);
    await expectVersionResult(await postVersion(target(), org.owner, asset.id, { blobId: pending.blob.id }), 201);
    // A blob that already made a version of this file is still not the caller's.
    await expectErrorEnvelope(await postVersion(target(), org.owner, asset.id, { blobId: theirs }), "not_found");
  });

  test("new version: a blob another file, a version, a thumbnail or a document image uses is 409 conflict", async () => {
    const { org, asset } = await ownedFile();
    const other = await attachedFile(target(), org.owner, textFile("other.txt", "belongs to another file"));
    const picture = await imageFile(target(), org.owner);
    await json(await putVersionThumbnail(target(), org.owner, picture.id, currentVersionOf(picture).id, webpBytes(100, 80)), 200);
    const doc = await createAssetAs(target(), org.owner, { kind: "doc", title: "Plan" });
    const image = await readyPlainBlob(target(), org.owner, { filename: "chart.png", contentType: "image/png", bytes: pngBytes(64, 48) });
    const images = `${ASSETS_PATH}/${doc.id}/images`;
    await json(await api(target(), "POST", images, { cookie: org.owner.cookie, body: { blobId: image.blobId } }), 201);

    const inUse = [
      (await fileVersionsOf(target(), org.orgId, other.id))[0]?.blobId,
      (await fileVersionsOf(target(), org.orgId, asset.id))[0]?.blobId,
      (await fileVersionsOf(target(), org.orgId, picture.id))[0]?.thumbnailBlobId,
      image.blobId,
    ];
    const before = await stateOf(target(), org.orgId, asset.id);
    for (const blobId of inUse) {
      await expectErrorEnvelope(await postVersion(target(), org.owner, asset.id, { blobId }), "conflict");
    }
    expect(await stateOf(target(), org.orgId, asset.id)).toEqual(before);
    await json(await api(target(), "GET", `${images}/${image.blobId}/download`, { cookie: org.owner.cookie }), 200);
    expect((await downloadOf(target(), org.owner, picture.id, "thumbnail")).bytes).toEqual(webpBytes(100, 80));
  });

  test("new version: the same POST again is 200 with its version, also after another editor uploaded a third", async () => {
    const { org, asset } = await ownedFile(editSpace);
    const second = await uploadVersion(target(), org.owner, asset.id, PLAN_V2);
    const once = await stateOf(target(), org.orgId, asset.id);

    const again = await expectVersionResult(await postVersion(target(), org.owner, asset.id, { blobId: second.blobId }), 200);
    expect(again.version).toEqual(second.version);
    expect(await stateOf(target(), org.orgId, asset.id)).toEqual(once);
    expect(await fileVersionCreatedAudit(target(), org.orgId)).toHaveLength(2);

    const third = await uploadVersion(target(), org.member, asset.id, textFile("plan-v3.txt", "third draft, by a colleague"));
    const after = await stateOf(target(), org.orgId, asset.id);
    const late = await expectVersionResult(await postVersion(target(), org.owner, asset.id, { blobId: second.blobId }), 200);
    const { supersededAt, keptUntil } = late.version;
    expect(late.version).toEqual({ ...second.version, isCurrent: false, supersededAt, keptUntil });
    expect(supersededAt).toMatch(TIMESTAMP);
    expect(keptUntil).toMatch(TIMESTAMP);
    expect(Date.parse(keptUntil as string) - Date.parse(supersededAt as string)).toBe(30 * DAY_MS);
    expect(currentVersionOf(late.asset).id).toBe(third.version.id);
    expect(third.version.versionNumber).toBe(3);
    expect(await stateOf(target(), org.orgId, asset.id)).toEqual(after);
  });

  test("new version: two editors at once are both 201 with numbers 2 and 3", async () => {
    const { org, asset } = await ownedFile(editSpace);
    const mine = await readyVersionBlob(target(), org.owner, asset.id, PLAN_V2);
    const theirs = await readyVersionBlob(target(), org.member, asset.id, textFile("plan-member.txt", "the colleague's draft"));

    const results = await Promise.all([
      postVersion(target(), org.owner, asset.id, { blobId: mine }),
      postVersion(target(), org.member, asset.id, { blobId: theirs }),
    ]);
    const versions = await Promise.all(results.map(async (res) => (await expectVersionResult(res, 201)).version));

    expect(versions.map((version) => version.versionNumber).sort()).toEqual([2, 3]);
    expect(await fileVersionsOf(target(), org.orgId, asset.id)).toHaveLength(3);
    const last = versions.find((version) => version.versionNumber === 3);
    expect(await assetCurrentVersionId(target(), asset.id)).toBe(last?.id as string);
  });

  test("same bytes: a new version under its new name that adds nothing to the storage; another declared type does", async () => {
    const { org, asset } = await ownedFile();
    const token = await openedLink(target(), org.owner, org.member, asset.id);
    await uploadVersion(target(), org.owner, asset.id, PLAN_V2);
    const storage = () => api(target(), "GET", "/v1/workspace/storage", { cookie: org.owner.cookie }).then((res) => json(res, 200));
    const before = await storage();
    const [first] = await fileVersionsOf(target(), org.orgId, asset.id);

    // The bytes of an older version, then the bytes of the current one.
    for (const [number, filename] of [
      [3, "plan-final.txt"],
      [4, "plan-final-again.txt"],
    ] as const) {
      const file = { ...PLAN_V1, filename };
      const { version, blobId, asset: answered } = await uploadVersion(target(), org.owner, asset.id, file);
      expect([version.versionNumber, version.filename, version.sizeBytes]).toEqual([number, filename, file.bytes.length]);
      expect(currentVersionOf(answered).filename).toBe(filename);
      expect(await storage()).toEqual(before);
      expect(await reservationSize(target(), org.orgId, blobId)).toBeNull();
      expect((await fileVersionsOf(target(), org.orgId, asset.id))[number - 1]?.blobId).toBe(first?.blobId as string);
      expect(currentVersionOf(await getAsset(target(), org.owner, asset.id)).filename).toBe(filename);
      for (const downloaded of [await downloadOf(target(), org.owner, asset.id), await linkDownloadOf(target(), org.member, token)]) {
        expect([downloaded.filename, downloaded.sizeBytes]).toEqual([filename, file.bytes.length]);
        expect(downloaded.bytes).toEqual(file.bytes);
      }
      const again = await expectVersionResult(await postVersion(target(), org.owner, asset.id, { blobId }), 200);
      expect(again.version).toEqual(version);
    }

    const retyped = await uploadVersion(target(), org.owner, asset.id, { ...PLAN_V1, filename: "plan.csv", contentType: "text/csv" });
    expect(retyped.version.contentType).toBe("text/csv");
    expect((await fileVersionsOf(target(), org.orgId, asset.id))[4]?.blobId).toBe(retyped.blobId);
    expect(await storage()).toMatchObject({ usedBytes: 2 * PLAN_V1.bytes.length + PLAN_V2.bytes.length });
  });

  test("same bytes: in a full organization they still make a version, other bytes are 409 and change nothing", async () => {
    const { org, asset } = await ownedFile();
    // Plain uploads hold no reservation, so the POST itself has to judge the quota.
    const same = await readyPlainBlob(target(), org.owner, { ...PLAN_V1, filename: "copy.txt" });
    const other = await readyPlainBlob(target(), org.owner, PLAN_V2);
    await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT, 0, 0);
    const before = await stateOf(target(), org.orgId, asset.id);

    const res = await postVersion(target(), org.owner, asset.id, { blobId: other.blobId });
    await expectErrorEnvelope(res, "workspace_storage_limit_reached");
    expect(await stateOf(target(), org.orgId, asset.id)).toEqual(before);

    const { version } = await expectVersionResult(await postVersion(target(), org.owner, asset.id, { blobId: same.blobId }), 201);
    expect([version.versionNumber, version.filename]).toEqual([2, "copy.txt"]);
    expect(await orgStorage(target(), org.orgId)).toEqual(before.storage);
  });

  test("duplicate and move of a file at version 3: the copy is version 1 of the current one, the move changes no number", async () => {
    const { org, asset } = await ownedFile();
    await uploadVersion(target(), org.owner, asset.id, PLAN_V2);
    await uploadVersion(target(), org.owner, asset.id, { ...PLAN_V1, filename: "plan-approved.txt" });
    const before = await stateOf(target(), org.orgId, asset.id);
    expect(before.versions.map((row) => row.versionNumber)).toEqual([1, 2, 3]);

    const res = await api(target(), "POST", `${ASSETS_PATH}/${asset.id}/duplicate`, { cookie: org.owner.cookie, body: {} });
    const copy = await json<FileAsset>(res, 201);
    const current = currentVersionOf(copy);
    expect([current.versionNumber, current.filename, current.sizeBytes]).toEqual([1, "plan-approved.txt", PLAN_V1.bytes.length]);
    const copied = await fileVersionsOf(target(), org.orgId, copy.id);
    expect(copied).toHaveLength(1);
    expect(copied[0]?.blobId).toBe(before.versions[2]?.blobId as string);
    const downloaded = await downloadOf(target(), org.owner, copy.id);
    expect(downloaded.filename).toBe("plan-approved.txt");
    expect(downloaded.bytes).toEqual(PLAN_V1.bytes);
    expect(await stateOf(target(), org.orgId, asset.id)).toEqual(before);

    const space = await editSpace(target(), org.owner);
    const moved = await api(target(), "POST", `${ASSETS_PATH}/${asset.id}/move`, { cookie: org.owner.cookie, body: { spaceId: space.id } });
    await json(moved, 200);
    expect(currentVersionOf(await getAsset(target(), org.owner, asset.id)).filename).toBe("plan-approved.txt");
    expect(await stateOf(target(), org.orgId, asset.id)).toEqual(before);
  });
});
