// Contract for W4-2c slice C (plan items 15 to 20, Decisions 8, 9, 11 and 15): Drive upload-init
// with a quota reservation, attach-once with its ledger moves, browser thumbnails on their own
// route, the Drive duplicate hook, and the quota guard on the other asset kinds. Both targets.
// Written before the slice; do not edit to make them pass. Numbers refer to the plan.
import { expect, setDefaultTimeout, test } from "bun:test";

import { signInOn, spawnServer } from "./calendar-rsvp-fixtures.ts";
import { freshIp, WEB_ORIGIN } from "./fixtures.ts";
import { describeContract, expectErrorEnvelope, type ErrorEnvelope } from "./harness.ts";
import { api, json, person, type Person } from "./org-fixtures.ts";
import { oldAsset, syncOrgTuples, trashAsset } from "./workspace-fixtures.ts";
import {
  ASSETS_PATH,
  attachedFile,
  attachRaw,
  assetCurrentVersionId,
  bytesOf,
  completeBlob,
  createAssetAs,
  currentVersionOf,
  editSpace,
  expectAttached,
  expectCreatedUpload,
  fileVersionCreatedAudit,
  fileVersionsOf,
  freshOrg,
  grantGuestSpaceAccess,
  hasThumbnailOf,
  hiddenSpace,
  initPlainBlob,
  initUpload,
  insertExpiredReservation,
  jpegBytes,
  ORG_QUOTA_LIMIT,
  orgStorage,
  padTo,
  pngBytes,
  putBytes,
  putThumbnail,
  readyPlainBlob,
  readyWorkspaceBlob,
  reclaimJobCount,
  refsRow,
  reservationSize,
  setOrgStorage,
  THUMBNAIL_MAX_BYTES,
  thumbnailBlobCount,
  thumbnailReservationCount,
  viewSpace,
  webpBytes,
  type FileAsset,
} from "./workspace-files-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

/** The field pointers of a 400 invalid_request, such as "/body". */
function fieldsOf(envelope: ErrorEnvelope): string[] {
  return (envelope.error.errors ?? []).map((error) => error.field);
}

describeContract("workspace-files", (target) => {
  /** A JPEG or WebP file asset attached by `caller`, optionally into a Space. */
  async function imageAsset(caller: Person, kind: "jpeg" | "webp", spaceId?: string): Promise<FileAsset> {
    const opts =
      kind === "jpeg"
        ? { filename: "photo.jpg", contentType: "image/jpeg", bytes: jpegBytes(800, 600) }
        : { filename: "anim.webp", contentType: "image/webp", bytes: webpBytes(640, 480) };
    return attachedFile(target(), caller, spaceId === undefined ? opts : { ...opts, spaceId });
  }

  test("15: My Drive upload-init answers like POST /v1/blobs and reserves the declared size", async () => {
    const org = await freshOrg(target());
    const bytes = bytesOf("hello drive");
    const before = await orgStorage(target(), org.orgId);

    const created = await expectCreatedUpload(
      target(),
      await initUpload(target(), org.member, { filename: "notes.txt", contentType: "text/plain", bytes }),
      org.orgId,
    );
    expect(created.blob.filename).toBe("notes.txt");
    expect(created.blob.contentType).toBe("text/plain");
    expect(created.blob.sizeBytes).toBe(bytes.length);
    expect(created.blob.uploadedAt).toBeNull();

    expect(await reservationSize(target(), org.orgId, created.blob.id)).toBe(bytes.length);
    const after = await orgStorage(target(), org.orgId);
    expect(after.reservedBytes).toBe(before.reservedBytes + bytes.length);
    expect(after.activeBlobBytes).toBe(before.activeBlobBytes);
  });

  test("15: upload-init in a Space the caller edits succeeds and reserves", async () => {
    const org = await freshOrg(target());
    const space = await editSpace(target(), org.owner);
    const bytes = bytesOf("space file");

    const created = await expectCreatedUpload(
      target(),
      await initUpload(target(), org.member, { filename: "shared.txt", contentType: "text/plain", bytes, spaceId: space.id }),
      org.orgId,
    );
    expect(await reservationSize(target(), org.orgId, created.blob.id)).toBe(bytes.length);
  });

  test("15: upload-init in a Space the caller only views is 403 permission_denied and reserves nothing", async () => {
    const org = await freshOrg(target());
    const space = await viewSpace(target(), org.owner);
    const before = await orgStorage(target(), org.orgId);

    await expectErrorEnvelope(
      await initUpload(target(), org.member, {
        filename: "shared.txt",
        contentType: "text/plain",
        bytes: bytesOf("space file"),
        spaceId: space.id,
      }),
      "permission_denied",
    );
    expect((await orgStorage(target(), org.orgId)).reservedBytes).toBe(before.reservedBytes);
  });

  test("15: upload-init in a Space the caller cannot see is 404 not_found (its manager still can)", async () => {
    const org = await freshOrg(target());
    const space = await hiddenSpace(target(), org.owner);
    const opts = { filename: "shared.txt", contentType: "text/plain", bytes: bytesOf("space file"), spaceId: space.id };

    await expectErrorEnvelope(await initUpload(target(), org.member, opts), "not_found");
    await expectCreatedUpload(target(), await initUpload(target(), org.owner, opts), org.orgId);
  });

  test("15: upload-init for a Doc or Slide the caller edits succeeds", async () => {
    const org = await freshOrg(target());
    const space = await editSpace(target(), org.owner);
    const doc = await oldAsset(target(), org.owner, "doc", "Plan", space.id);
    const slide = await oldAsset(target(), org.owner, "slide", "Deck", space.id);
    const bytes = bytesOf("embedded image");

    await expectCreatedUpload(
      target(),
      await initUpload(target(), org.member, { filename: "img.png", contentType: "image/png", bytes, assetId: doc.id }),
      org.orgId,
    );
    await expectCreatedUpload(
      target(),
      await initUpload(target(), org.member, { filename: "img.png", contentType: "image/png", bytes, assetId: slide.id }),
      org.orgId,
    );
  });

  test("15: upload-init for a Doc the caller only views is 403 permission_denied", async () => {
    const org = await freshOrg(target());
    const space = await viewSpace(target(), org.owner);
    const doc = await oldAsset(target(), org.owner, "doc", "Plan", space.id);

    await expectErrorEnvelope(
      await initUpload(target(), org.member, { filename: "img.png", contentType: "image/png", bytes: bytesOf("img"), assetId: doc.id }),
      "permission_denied",
    );
  });

  test("15: upload-init for a Doc the caller cannot see is 404 not_found (its owner still can)", async () => {
    const org = await freshOrg(target());
    const space = await hiddenSpace(target(), org.owner);
    const doc = await oldAsset(target(), org.owner, "doc", "Secret plan", space.id);
    const opts = { filename: "img.png", contentType: "image/png", bytes: bytesOf("img"), assetId: doc.id };

    await expectErrorEnvelope(await initUpload(target(), org.member, opts), "not_found");
    await expectCreatedUpload(target(), await initUpload(target(), org.owner, opts), org.orgId);
  });

  test("15: upload-init with a file assetId is 409 conflict", async () => {
    const org = await freshOrg(target());
    const file = await attachedFile(target(), org.owner, {
      filename: "notes.txt",
      contentType: "text/plain",
      bytes: bytesOf("a file"),
    });

    await expectErrorEnvelope(
      await initUpload(target(), org.owner, { filename: "img.png", contentType: "image/png", bytes: bytesOf("img"), assetId: file.id }),
      "conflict",
    );
  });

  test("15: upload-init with a sheet assetId is 409 conflict (another kind)", async () => {
    const org = await freshOrg(target());
    const sheet = await oldAsset(target(), org.owner, "sheet", "Forecast");

    await expectErrorEnvelope(
      await initUpload(target(), org.owner, { filename: "img.png", contentType: "image/png", bytes: bytesOf("img"), assetId: sheet.id }),
      "conflict",
    );
  });

  test("15: spaceId and assetId together is 400 invalid_request", async () => {
    const org = await freshOrg(target());
    const space = await editSpace(target(), org.owner);
    const asset = await createAssetAs(target(), org.owner, { kind: "base", title: "Plan", spaceId: space.id });

    await expectErrorEnvelope(
      await initUpload(target(), org.owner, {
        filename: "img.png",
        contentType: "image/png",
        bytes: bytesOf("img"),
        spaceId: space.id,
        assetId: asset.id,
      }),
      "invalid_request",
    );
  });

  test("15: a guest with neither spaceId nor assetId is 403 permission_denied", async () => {
    const org = await freshOrg(target());

    await expectErrorEnvelope(
      await initUpload(target(), org.guest, { filename: "notes.txt", contentType: "text/plain", bytes: bytesOf("guest") }),
      "permission_denied",
    );
  });

  test("15: an org at its limit is 409 workspace_storage_limit_reached and reserves nothing", async () => {
    const org = await freshOrg(target());
    await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT, 0, 0);

    await expectErrorEnvelope(
      await initUpload(target(), org.member, { filename: "notes.txt", contentType: "text/plain", bytes: bytesOf("no room") }),
      "workspace_storage_limit_reached",
    );
    const after = await orgStorage(target(), org.orgId);
    expect(after.activeBlobBytes).toBe(ORG_QUOTA_LIMIT);
    expect(after.reservedBytes).toBe(0);
  });

  test("15: an org at its limit succeeds once an expired reservation that frees enough space is pruned", async () => {
    const org = await freshOrg(target());
    // A completed plain blob (no reservation of its own) carries the expired reservation row.
    const stale = await readyPlainBlob(target(), org.member, {
      filename: "stale.bin",
      contentType: "application/octet-stream",
      bytes: new Uint8Array(100).fill(65),
    });
    await insertExpiredReservation(target(), org.orgId, stale.blobId, 100);
    // Used is 40 bytes over the limit; freeing the expired 100 makes room for the new 50.
    await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT - 60, 0, 100);

    const created = await expectCreatedUpload(
      target(),
      await initUpload(target(), org.member, {
        filename: "fresh.bin",
        contentType: "application/octet-stream",
        bytes: new Uint8Array(50).fill(66),
      }),
      org.orgId,
    );
    expect(await reservationSize(target(), org.orgId, stale.blobId)).toBeNull();
    expect(await reservationSize(target(), org.orgId, created.blob.id)).toBe(50);
    expect(await reclaimJobCount(target(), org.orgId, stale.blobId)).toBeGreaterThanOrEqual(1);
    const after = await orgStorage(target(), org.orgId);
    expect(after.activeBlobBytes).toBe(ORG_QUOTA_LIMIT - 60);
    expect(after.reservedBytes).toBe(50);
  });

  test("15: an upload-init that fits leaves an expired reservation in place and schedules no reclaim", async () => {
    const org = await freshOrg(target());
    const stale = await readyPlainBlob(target(), org.member, {
      filename: "stale.bin",
      contentType: "application/octet-stream",
      bytes: new Uint8Array(100).fill(65),
    });
    await insertExpiredReservation(target(), org.orgId, stale.blobId, 100);

    const created = await expectCreatedUpload(
      target(),
      await initUpload(target(), org.member, {
        filename: "fresh.bin",
        contentType: "application/octet-stream",
        bytes: new Uint8Array(50).fill(66),
      }),
      org.orgId,
    );
    expect(await reservationSize(target(), org.orgId, stale.blobId)).toBe(100);
    expect(await reclaimJobCount(target(), org.orgId, stale.blobId)).toBe(0);
    expect(await reservationSize(target(), org.orgId, created.blob.id)).toBe(50);
    const after = await orgStorage(target(), org.orgId);
    expect(after.activeBlobBytes).toBe(0);
    expect(after.reservedBytes).toBe(50);
  });

  test("16: attach creates the file asset with version 1, refs, audit, and leaves reserved plus active unchanged", async () => {
    const org = await freshOrg(target());
    const bytes = bytesOf("attach me please");
    const ready = await readyWorkspaceBlob(target(), org.member, {
      filename: "report.txt",
      contentType: "text/plain",
      bytes,
    });
    const before = await orgStorage(target(), org.orgId);

    const asset = await expectAttached(await attachRaw(target(), org.member, { blobId: ready.blobId }));
    expect(asset.title).toBe("report.txt");
    expect(asset.owner.id).toBe(org.member.userId);
    expect(asset.space).toBeNull();
    const version = currentVersionOf(asset);
    expect(version.versionNumber).toBe(1);
    expect(version.sizeBytes).toBe(bytes.length);
    expect(version.contentType).toBe("text/plain");
    expect(version.filename).toBe("report.txt");
    expect(version.hasThumbnail).toBe(false);

    const after = await orgStorage(target(), org.orgId);
    expect(after.reservedBytes + after.activeBlobBytes).toBe(before.reservedBytes + before.activeBlobBytes);
    expect(after.reservedBytes).toBe(before.reservedBytes - bytes.length);
    expect(after.activeBlobBytes).toBe(before.activeBlobBytes + bytes.length);
    expect(await reservationSize(target(), org.orgId, ready.blobId)).toBeNull();

    const versions = await fileVersionsOf(target(), org.orgId, asset.id);
    expect(versions).toHaveLength(1);
    expect(versions[0]?.blobId).toBe(ready.blobId);
    expect(versions[0]?.versionNumber).toBe(1);
    expect(versions[0]?.thumbnailBlobId).toBeNull();
    expect(versions[0]?.isPinned).toBe(false);
    expect(versions[0]?.createdBy).toBe(org.member.userId);
    expect(version.id).toBe(versions[0]?.id);
    expect(await assetCurrentVersionId(target(), asset.id)).toBe(versions[0]?.id);

    expect(await refsRow(target(), org.orgId, ready.blobId)).toEqual({
      sizeBytes: bytes.length,
      liveRefCount: 1,
      trashedRefCount: 0,
    });

    const audit = await fileVersionCreatedAudit(target(), org.orgId);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.blobId).toBe(ready.blobId);
    expect(audit[0]?.versionNumber).toBe("1");
    expect(audit[0]?.sizeBytes).toBe(String(bytes.length));
  });

  test("16: attach with a title into an edit Space uses both", async () => {
    const org = await freshOrg(target());
    const space = await editSpace(target(), org.owner);
    const ready = await readyWorkspaceBlob(target(), org.member, {
      filename: "data.txt",
      contentType: "text/plain",
      bytes: bytesOf("quarterly numbers"),
    });

    const asset = await expectAttached(
      await attachRaw(target(), org.member, { blobId: ready.blobId, title: "Quarterly data", spaceId: space.id }),
    );
    expect(asset.title).toBe("Quarterly data");
    expect(asset.space?.id).toBe(space.id);
    expect(currentVersionOf(asset).filename).toBe("data.txt");
  });

  test("16: attaching a pending blob is 409 conflict, and completing it then attaches", async () => {
    const org = await freshOrg(target());
    const bytes = bytesOf("not ready yet");
    const created = await expectCreatedUpload(
      target(),
      await initPlainBlob(target(), org.member, { filename: "pending.txt", contentType: "text/plain", bytes }),
      org.orgId,
    );

    await expectErrorEnvelope(await attachRaw(target(), org.member, { blobId: created.blob.id }), "conflict");

    await putBytes(created, bytes, target());
    await completeBlob(target(), org.member, created.blob.id);
    await expectAttached(await attachRaw(target(), org.member, { blobId: created.blob.id }));
  });

  test("16: attaching another person's blob is 404 not_found (its owner still can)", async () => {
    const org = await freshOrg(target());
    const ready = await readyPlainBlob(target(), org.owner, {
      filename: "owner.txt",
      contentType: "text/plain",
      bytes: bytesOf("belongs to the owner"),
    });

    await expectErrorEnvelope(await attachRaw(target(), org.member, { blobId: ready.blobId }), "not_found");
    await expectAttached(await attachRaw(target(), org.owner, { blobId: ready.blobId }));
  });

  test("16: attaching a blob from another org is 404 not_found (its owner still can)", async () => {
    const org = await freshOrg(target());
    const outsider = await person(target(), "owner");
    await syncOrgTuples(target(), outsider.orgId);
    const ready = await readyPlainBlob(target(), outsider, {
      filename: "foreign.txt",
      contentType: "text/plain",
      bytes: bytesOf("another org"),
    });

    await expectErrorEnvelope(await attachRaw(target(), org.member, { blobId: ready.blobId }), "not_found");
    await expectAttached(await attachRaw(target(), outsider, { blobId: ready.blobId }));
  });

  test("16: attaching the same blob twice is 409 conflict the second time", async () => {
    const org = await freshOrg(target());
    const ready = await readyWorkspaceBlob(target(), org.member, {
      filename: "once.txt",
      contentType: "text/plain",
      bytes: bytesOf("only once"),
    });

    await expectAttached(await attachRaw(target(), org.member, { blobId: ready.blobId }));
    await expectErrorEnvelope(await attachRaw(target(), org.member, { blobId: ready.blobId }), "conflict");
  });

  test("16: a plain POST /v1/blobs blob has no reservation and attaches when there is room", async () => {
    const org = await freshOrg(target());
    const bytes = bytesOf("plain upload");
    const ready = await readyPlainBlob(target(), org.member, { filename: "plain.txt", contentType: "text/plain", bytes });
    expect(await reservationSize(target(), org.orgId, ready.blobId)).toBeNull();
    const before = await orgStorage(target(), org.orgId);

    const asset = await expectAttached(await attachRaw(target(), org.member, { blobId: ready.blobId }));
    const version = currentVersionOf(asset);
    expect(version.sizeBytes).toBe(bytes.length);
    expect(version.hasThumbnail).toBe(false);
    expect(await refsRow(target(), org.orgId, ready.blobId)).toEqual({ sizeBytes: bytes.length, liveRefCount: 1, trashedRefCount: 0 });

    const after = await orgStorage(target(), org.orgId);
    expect(after.activeBlobBytes).toBe(before.activeBlobBytes + bytes.length);
    expect(after.reservedBytes).toBe(before.reservedBytes);
  });

  test("16: a plain blob does not attach when the org is full (409 workspace_storage_limit_reached)", async () => {
    const org = await freshOrg(target());
    const ready = await readyPlainBlob(target(), org.member, {
      filename: "plain.txt",
      contentType: "text/plain",
      bytes: bytesOf("plain upload"),
    });
    await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT, 0, 0);

    await expectErrorEnvelope(
      await attachRaw(target(), org.member, { blobId: ready.blobId }),
      "workspace_storage_limit_reached",
    );
    expect(await refsRow(target(), org.orgId, ready.blobId)).toBeNull();
    expect((await orgStorage(target(), org.orgId)).activeBlobBytes).toBe(ORG_QUOTA_LIMIT);
  });

  test("16: a reservation that filled the quota exactly still attaches (201)", async () => {
    const org = await freshOrg(target());
    const bytes = bytesOf("exact fit");
    await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT - bytes.length, 0, 0);
    const ready = await readyWorkspaceBlob(target(), org.member, { filename: "exact.txt", contentType: "text/plain", bytes });
    const before = await orgStorage(target(), org.orgId);
    expect(before.reservedBytes).toBe(bytes.length);
    expect(before.activeBlobBytes).toBe(ORG_QUOTA_LIMIT - bytes.length);

    await expectAttached(await attachRaw(target(), org.member, { blobId: ready.blobId }));

    const after = await orgStorage(target(), org.orgId);
    expect(after.reservedBytes + after.activeBlobBytes).toBe(ORG_QUOTA_LIMIT);
    expect(after.reservedBytes).toBe(0);
    expect(await refsRow(target(), org.orgId, ready.blobId)).toEqual({ sizeBytes: bytes.length, liveRefCount: 1, trashedRefCount: 0 });
  });

  test("16: attach into a Space the caller only views is 403 permission_denied", async () => {
    const org = await freshOrg(target());
    const space = await viewSpace(target(), org.owner);
    const ready = await readyPlainBlob(target(), org.member, {
      filename: "view.txt",
      contentType: "text/plain",
      bytes: bytesOf("view only space"),
    });

    await expectErrorEnvelope(
      await attachRaw(target(), org.member, { blobId: ready.blobId, spaceId: space.id }),
      "permission_denied",
    );
  });

  test("16: attach into a Space the caller cannot see is 404 not_found (My Drive still works)", async () => {
    const org = await freshOrg(target());
    const space = await hiddenSpace(target(), org.owner);
    const ready = await readyPlainBlob(target(), org.member, {
      filename: "hidden.txt",
      contentType: "text/plain",
      bytes: bytesOf("hidden space"),
    });

    await expectErrorEnvelope(await attachRaw(target(), org.member, { blobId: ready.blobId, spaceId: space.id }), "not_found");
    await expectAttached(await attachRaw(target(), org.member, { blobId: ready.blobId }));
  });

  test("18: an editor sets a WebP thumbnail on a JPEG file", async () => {
    const org = await freshOrg(target());
    const asset = await imageAsset(org.owner, "jpeg");
    const [versionBefore] = await fileVersionsOf(target(), org.orgId, asset.id);
    const thumb = webpBytes(200, 150);
    const before = await orgStorage(target(), org.orgId);

    const res = await putThumbnail(target(), org.owner, asset.id, thumb, "image/webp");
    expect(hasThumbnailOf(await json(res, 200))).toBe(true);

    const versions = await fileVersionsOf(target(), org.orgId, asset.id);
    expect(versions).toHaveLength(1);
    expect(versions[0]?.id).toBe(versionBefore?.id);
    expect(versions[0]?.thumbnailBlobId).not.toBeNull();
    const thumbnailId = versions[0]?.thumbnailBlobId as string;
    expect(await refsRow(target(), org.orgId, thumbnailId)).toEqual({ sizeBytes: thumb.length, liveRefCount: 1, trashedRefCount: 0 });
    expect(await refsRow(target(), org.orgId, versionBefore?.blobId as string)).toEqual({
      sizeBytes: jpegBytes(800, 600).length,
      liveRefCount: 1,
      trashedRefCount: 0,
    });

    const after = await orgStorage(target(), org.orgId);
    expect(after.activeBlobBytes).toBe(before.activeBlobBytes + thumb.length);
    expect(after.reservedBytes).toBe(before.reservedBytes);
  });

  test("18: an editor sets a JPEG thumbnail on a WebP file, at the 400px boundary", async () => {
    const org = await freshOrg(target());
    const asset = await imageAsset(org.owner, "webp");
    const thumb = jpegBytes(400, 400);

    const res = await putThumbnail(target(), org.owner, asset.id, thumb, "image/jpeg");
    expect(hasThumbnailOf(await json(res, 200))).toBe(true);

    const [version] = await fileVersionsOf(target(), org.orgId, asset.id);
    expect(version?.thumbnailBlobId).not.toBeNull();
    expect(await refsRow(target(), org.orgId, version?.thumbnailBlobId as string)).toEqual({
      sizeBytes: thumb.length,
      liveRefCount: 1,
      trashedRefCount: 0,
    });
  });

  test("18: replacing a thumbnail deletes the old refs row and schedules one blob.reclaim", async () => {
    const org = await freshOrg(target());
    const asset = await imageAsset(org.owner, "jpeg");
    const first = webpBytes(100, 100);
    await json(await putThumbnail(target(), org.owner, asset.id, first, "image/webp"), 200);
    const [beforeReplace] = await fileVersionsOf(target(), org.orgId, asset.id);
    const oldThumbnailId = beforeReplace?.thumbnailBlobId as string;
    expect(await refsRow(target(), org.orgId, oldThumbnailId)).toEqual({ sizeBytes: first.length, liveRefCount: 1, trashedRefCount: 0 });

    const second = jpegBytes(120, 90);
    const res = await putThumbnail(target(), org.owner, asset.id, second, "image/jpeg");
    expect(hasThumbnailOf(await json(res, 200))).toBe(true);

    const [version] = await fileVersionsOf(target(), org.orgId, asset.id);
    expect(version?.thumbnailBlobId).not.toBe(oldThumbnailId);
    expect(version?.thumbnailBlobId).not.toBeNull();
    expect(await refsRow(target(), org.orgId, oldThumbnailId)).toBeNull();
    expect(await reclaimJobCount(target(), org.orgId, oldThumbnailId)).toBe(1);
    expect(await refsRow(target(), org.orgId, version?.thumbnailBlobId as string)).toEqual({
      sizeBytes: second.length,
      liveRefCount: 1,
      trashedRefCount: 0,
    });
  });

  test("18: replacing a thumbnail keeps the old blob while a duplicate still references it", async () => {
    const org = await freshOrg(target());
    const asset = await imageAsset(org.owner, "jpeg");
    const first = webpBytes(80, 80);
    await json(await putThumbnail(target(), org.owner, asset.id, first, "image/webp"), 200);
    const [source] = await fileVersionsOf(target(), org.orgId, asset.id);
    const oldThumbnailId = source?.thumbnailBlobId as string;

    const copy = await json<FileAsset>(
      await api(target(), "POST", `${ASSETS_PATH}/${asset.id}/duplicate`, { cookie: org.owner.cookie, body: {} }),
      201,
    );
    const second = jpegBytes(120, 90);
    await json(await putThumbnail(target(), org.owner, asset.id, second, "image/jpeg"), 200);

    // The copy still serves the first thumbnail, which counts once in active bytes and is never reclaimed.
    const issued = await json<{ url: string }>(
      await api(target(), "GET", `${ASSETS_PATH}/${copy.id}/download?variant=thumbnail`, { cookie: org.owner.cookie }),
      200,
    );
    const served = await target().external(issued.url);
    expect(served.status).toBe(200);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(first);
    expect(await refsRow(target(), org.orgId, oldThumbnailId)).toEqual({
      sizeBytes: first.length,
      liveRefCount: 1,
      trashedRefCount: 0,
    });
    expect(await reclaimJobCount(target(), org.orgId, oldThumbnailId)).toBe(0);
    const after = await orgStorage(target(), org.orgId);
    expect(after.activeBlobBytes).toBe(jpegBytes(800, 600).length + first.length + second.length);
  });

  test("18: a thumbnail over the byte limit is 413 payload_too_large; exactly the limit is accepted", async () => {
    const org = await freshOrg(target());
    const asset = await imageAsset(org.owner, "jpeg");

    await expectErrorEnvelope(
      await putThumbnail(target(), org.owner, asset.id, padTo(jpegBytes(10, 10), THUMBNAIL_MAX_BYTES + 1), "image/jpeg"),
      "payload_too_large",
    );

    const res = await putThumbnail(target(), org.owner, asset.id, padTo(jpegBytes(10, 10), THUMBNAIL_MAX_BYTES), "image/jpeg");
    expect(hasThumbnailOf(await json(res, 200))).toBe(true);
  });

  test("18: a PNG thumbnail is 400 invalid_request on /body", async () => {
    const org = await freshOrg(target());
    const asset = await imageAsset(org.owner, "jpeg");

    const envelope = await expectErrorEnvelope(
      await putThumbnail(target(), org.owner, asset.id, pngBytes(10, 10), "image/png"),
      "invalid_request",
    );
    expect(fieldsOf(envelope)).toContain("/body");
  });

  test("18: a declared thumbnail type that does not match the bytes is 400 invalid_request on /body", async () => {
    const org = await freshOrg(target());
    const asset = await imageAsset(org.owner, "jpeg");

    for (const [bytes, contentType] of [
      [jpegBytes(10, 10), "image/webp"],
      [webpBytes(10, 10), "image/jpeg"],
    ] as const) {
      const envelope = await expectErrorEnvelope(await putThumbnail(target(), org.owner, asset.id, bytes, contentType), "invalid_request");
      expect(fieldsOf(envelope)).toContain("/body");
    }
  });

  test("18: a thumbnail wider or taller than 400px is 400 invalid_request on /body", async () => {
    const org = await freshOrg(target());
    const asset = await imageAsset(org.owner, "jpeg");

    for (const [bytes, contentType] of [
      [jpegBytes(401, 100), "image/jpeg"],
      [webpBytes(100, 401), "image/webp"],
    ] as const) {
      const envelope = await expectErrorEnvelope(await putThumbnail(target(), org.owner, asset.id, bytes, contentType), "invalid_request");
      expect(fieldsOf(envelope)).toContain("/body");
    }
  });

  test("18: a viewer gets 403 permission_denied on thumbnail (the editor still can)", async () => {
    const org = await freshOrg(target());
    const space = await viewSpace(target(), org.owner);
    const asset = await imageAsset(org.owner, "jpeg", space.id);
    const thumb = webpBytes(50, 50);

    await expectErrorEnvelope(await putThumbnail(target(), org.member, asset.id, thumb, "image/webp"), "permission_denied");
    const res = await putThumbnail(target(), org.owner, asset.id, thumb, "image/webp");
    expect(hasThumbnailOf(await json(res, 200))).toBe(true);
  });

  test("18: a person who cannot see the asset gets 404 not_found on thumbnail (the owner still can)", async () => {
    const org = await freshOrg(target());
    const asset = await imageAsset(org.owner, "jpeg");
    const thumb = webpBytes(50, 50);

    await expectErrorEnvelope(await putThumbnail(target(), org.member, asset.id, thumb, "image/webp"), "not_found");
    const res = await putThumbnail(target(), org.owner, asset.id, thumb, "image/webp");
    expect(hasThumbnailOf(await json(res, 200))).toBe(true);
  });

  test("18: a thumbnail on a non-image file is 409 conflict", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "notes.txt",
      contentType: "text/plain",
      bytes: bytesOf("just text, no image"),
    });

    await expectErrorEnvelope(await putThumbnail(target(), org.owner, asset.id, jpegBytes(10, 10), "image/jpeg"), "conflict");
  });

  test("19: duplicating a file copies version 1 and its thumbnail; refs reach 2 and active is unchanged", async () => {
    const org = await freshOrg(target());
    const asset = await imageAsset(org.owner, "jpeg");
    const thumb = webpBytes(80, 80);
    await json(await putThumbnail(target(), org.owner, asset.id, thumb, "image/webp"), 200);
    const [source] = await fileVersionsOf(target(), org.orgId, asset.id);
    const before = await orgStorage(target(), org.orgId);

    const copy = await json<FileAsset>(
      await api(target(), "POST", `${ASSETS_PATH}/${asset.id}/duplicate`, { cookie: org.owner.cookie, body: {} }),
      201,
    );
    expect(copy.id).not.toBe(asset.id);
    expect(copy.kind).toBe("file");
    expect(currentVersionOf(copy).hasThumbnail).toBe(true);
    expect(currentVersionOf(copy).versionNumber).toBe(1);

    const versions = await fileVersionsOf(target(), org.orgId, copy.id);
    expect(versions).toHaveLength(1);
    expect(versions[0]?.versionNumber).toBe(1);
    expect(versions[0]?.blobId).toBe(source?.blobId);
    expect(versions[0]?.thumbnailBlobId).toBe(source?.thumbnailBlobId);
    expect(versions[0]?.thumbnailBlobId).not.toBeNull();
    expect(versions[0]?.createdBy).toBe(org.owner.userId);
    expect(await assetCurrentVersionId(target(), copy.id)).toBe(versions[0]?.id);

    expect(await refsRow(target(), org.orgId, source?.blobId as string)).toEqual({
      sizeBytes: jpegBytes(800, 600).length,
      liveRefCount: 2,
      trashedRefCount: 0,
    });
    expect(await refsRow(target(), org.orgId, source?.thumbnailBlobId as string)).toEqual({
      sizeBytes: thumb.length,
      liveRefCount: 2,
      trashedRefCount: 0,
    });
    const audits = await fileVersionCreatedAudit(target(), org.orgId);
    expect(audits).toHaveLength(2);
    expect(audits[1]?.blobId).toBe(source?.blobId);
    expect(audits[1]?.versionNumber).toBe("1");
    expect(audits[1]?.sizeBytes).toBe(String(jpegBytes(800, 600).length));

    const after = await orgStorage(target(), org.orgId);
    expect(after.activeBlobBytes).toBe(before.activeBlobBytes);
    expect(after.reservedBytes).toBe(before.reservedBytes);
  });

  test("19: duplicating a file succeeds when the org is full", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "keep.txt",
      contentType: "text/plain",
      bytes: bytesOf("duplicate me"),
    });
    const [source] = await fileVersionsOf(target(), org.orgId, asset.id);
    await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT, 0, 0);

    const copy = await json<FileAsset>(
      await api(target(), "POST", `${ASSETS_PATH}/${asset.id}/duplicate`, { cookie: org.owner.cookie, body: {} }),
      201,
    );
    expect(copy.id).not.toBe(asset.id);
    expect(await refsRow(target(), org.orgId, source?.blobId as string)).toEqual({
      sizeBytes: bytesOf("duplicate me").length,
      liveRefCount: 2,
      trashedRefCount: 0,
    });
  });

  test("guest duplicate: a guest viewer cannot duplicate a file into My Drive, and the blob refcount does not change", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "shared.txt",
      contentType: "text/plain",
      bytes: bytesOf("guest copy"),
    });
    await json(
      await api(target(), "POST", `${ASSETS_PATH}/${asset.id}/grants`, {
        cookie: org.owner.cookie,
        body: { email: org.guest.email, role: "viewer" },
      }),
      201,
    );
    const [source] = await fileVersionsOf(target(), org.orgId, asset.id);
    const before = await refsRow(target(), org.orgId, source?.blobId as string);

    const view = await json<FileAsset>(await api(target(), "GET", `${ASSETS_PATH}/${asset.id}`, { cookie: org.guest.cookie }), 200);
    expect(view.access.canDuplicate).toBe(false);
    await expectErrorEnvelope(
      await api(target(), "POST", `${ASSETS_PATH}/${asset.id}/duplicate`, { cookie: org.guest.cookie, body: {} }),
      "permission_denied",
    );
    expect(await refsRow(target(), org.orgId, source?.blobId as string)).toEqual(before);
    const drive = await json<{ data: FileAsset[] }>(
      await api(target(), "GET", `${ASSETS_PATH}?view=my_drive&limit=100`, { cookie: org.guest.cookie }),
      200,
    );
    expect(drive.data.map((row) => row.id)).not.toContain(asset.id);
    expect(drive.data).toHaveLength(0);
  });

  test("11: a new base in a full org is 409 workspace_storage_limit_reached", async () => {
    const org = await freshOrg(target());
    await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT, 0, 0);

    await expectErrorEnvelope(
      await api(target(), "POST", ASSETS_PATH, { cookie: org.owner.cookie, body: { kind: "base", title: "No room" } }),
      "workspace_storage_limit_reached",
    );
  });

  test("11: duplicating a base in a full org is 409 workspace_storage_limit_reached", async () => {
    const org = await freshOrg(target());
    const base = await createAssetAs(target(), org.owner, { kind: "base", title: "Plan" });
    await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT, 0, 0);

    await expectErrorEnvelope(
      await api(target(), "POST", `${ASSETS_PATH}/${base.id}/duplicate`, { cookie: org.owner.cookie, body: {} }),
      "workspace_storage_limit_reached",
    );
  });

  test("11: an expired reservation is pruned for a new base, a new form and a duplicate of a base", async () => {
    const org = await freshOrg(target());
    const base = await createAssetAs(target(), org.owner, { kind: "base", title: "Plan" });
    const create = (kind: "base" | "form") => () =>
      api(target(), "POST", ASSETS_PATH, { cookie: org.owner.cookie, body: { kind, title: "Room again" } });
    // A base has no duplicate hook: with room again the answer is conflict, not the quota answer.
    const duplicate = () => api(target(), "POST", `${ASSETS_PATH}/${base.id}/duplicate`, { cookie: org.owner.cookie, body: {} });
    const ways = [
      { send: create("base"), check: (res: Response) => json(res, 201) },
      { send: create("form"), check: (res: Response) => json(res, 201) },
      { send: duplicate, check: (res: Response) => expectErrorEnvelope(res, "conflict") },
    ];
    for (const { send, check } of ways) {
      const stale = await readyPlainBlob(target(), org.member, {
        filename: "stale.bin",
        contentType: "application/octet-stream",
        bytes: new Uint8Array(100).fill(65),
      });
      await insertExpiredReservation(target(), org.orgId, stale.blobId, 100);
      await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT - 50, 0, 100);

      await check(await send());
      expect(await reservationSize(target(), org.orgId, stale.blobId)).toBeNull();
      expect((await orgStorage(target(), org.orgId)).reservedBytes).toBe(0);
    }
  });

  test("guest duplicate: in a full org a guest viewer still gets 403, not the quota answer", async () => {
    const org = await freshOrg(target());
    const file = await attachedFile(target(), org.owner, { filename: "plan.txt", contentType: "text/plain", bytes: bytesOf("plan") });
    await json(
      await api(target(), "POST", `${ASSETS_PATH}/${file.id}/grants`, {
        cookie: org.owner.cookie,
        body: { email: org.guest.email, role: "viewer" },
      }),
      201,
    );
    await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT, 0, 0);

    await expectErrorEnvelope(
      await api(target(), "POST", `${ASSETS_PATH}/${file.id}/duplicate`, { cookie: org.guest.cookie, body: {} }),
      "permission_denied",
    );
  });

  test("trashed: upload-init for a trashed Doc is 409 asset_trashed and reserves nothing", async () => {
    const org = await freshOrg(target());
    const doc = await oldAsset(target(), org.member, "doc", "Trashed plan");
    await trashAsset(target(), doc.id);
    const before = await orgStorage(target(), org.orgId);

    await expectErrorEnvelope(
      await initUpload(target(), org.member, {
        filename: "embedded.png",
        contentType: "image/png",
        bytes: bytesOf("embedded"),
        assetId: doc.id,
      }),
      "asset_trashed",
    );
    expect((await orgStorage(target(), org.orgId)).reservedBytes).toBe(before.reservedBytes);
  });

  test("15: a viewer on a trashed Doc gets 403 permission_denied on upload-init (the editor gets asset_trashed)", async () => {
    const org = await freshOrg(target());
    const space = await viewSpace(target(), org.owner);
    const doc = await oldAsset(target(), org.owner, "doc", "Trashed view doc", space.id);
    await trashAsset(target(), doc.id);
    const opts = {
      filename: "embedded.png",
      contentType: "image/png",
      bytes: bytesOf("embedded"),
      assetId: doc.id,
    };

    await expectErrorEnvelope(await initUpload(target(), org.member, opts), "permission_denied");
    await expectErrorEnvelope(await initUpload(target(), org.owner, opts), "asset_trashed");
  });

  test("trashed: a thumbnail on a trashed file is 409 asset_trashed", async () => {
    const org = await freshOrg(target());
    const asset = await imageAsset(org.member, "jpeg");
    await trashAsset(target(), asset.id);

    await expectErrorEnvelope(
      await putThumbnail(target(), org.member, asset.id, webpBytes(320, 240), "image/webp"),
      "asset_trashed",
    );
  });

  test("currentVersion: GET carries the version and list rows carry null", async () => {
    const org = await freshOrg(target());
    const asset = await imageAsset(org.member, "jpeg");

    const fetched = await json<FileAsset>(
      await api(target(), "GET", `${ASSETS_PATH}/${asset.id}`, { cookie: org.member.cookie }),
      200,
    );
    const version = currentVersionOf(fetched);
    expect(version.id).toBe(await assetCurrentVersionId(target(), asset.id));
    expect(version.versionNumber).toBe(1);
    expect(version.hasThumbnail).toBe(false);

    const page = await json<{ data: FileAsset[] }>(
      await api(target(), "GET", `${ASSETS_PATH}?view=my_drive`, { cookie: org.member.cookie }),
      200,
    );
    const row = page.data.find((candidate) => candidate.id === asset.id);
    expect(row, "the file is in the caller's list").toBeDefined();
    expect("currentVersion" in (row as object)).toBe(true);
    expect(row?.currentVersion).toBeNull();
  });

  test("16: a guest plain blob cannot attach into My Drive, but can into a Space they edit", async () => {
    const org = await freshOrg(target());
    const blob = await readyPlainBlob(target(), org.guest, {
      filename: "guest.txt",
      contentType: "text/plain",
      bytes: bytesOf("guest file"),
    });

    await expectErrorEnvelope(await attachRaw(target(), org.guest, { blobId: blob.blobId }), "permission_denied");

    const space = await editSpace(target(), org.owner);
    await grantGuestSpaceAccess(target(), org.orgId, space.id, org.guest.userId);
    const attached = await expectAttached(
      await attachRaw(target(), org.guest, { blobId: blob.blobId, spaceId: space.id }),
    );
    expect(attached.space?.id).toBe(space.id);
  });

  test("20: without object storage the three routes answer 503 unavailable after the session check", async () => {
    // Server only: it spawns a server with no object storage configured.
    if (target().name !== "server") return;
    const org = await freshOrg(target());
    const server = await spawnServer(target());
    try {
      const member = await signInOn(server, org.member);
      const blobId = crypto.randomUUID();
      const assetId = crypto.randomUUID();

      const headers = (contentType: string) => ({
        cookie: `achilles_session=${member.cookie}`,
        origin: WEB_ORIGIN,
        "content-type": contentType,
        "x-forwarded-for": freshIp(),
      });
      for (const res of [
        await server.target.fetch("/v1/workspace/uploads", {
          method: "POST",
          headers: headers("application/json"),
          body: JSON.stringify({ filename: "a.txt", contentType: "text/plain", sizeBytes: 1, sha256: "0".repeat(64) }),
        }),
        await server.target.fetch("/v1/workspace/files", {
          method: "POST",
          headers: headers("application/json"),
          body: JSON.stringify({ blobId }),
        }),
        await server.target.fetch(`/v1/workspace/assets/${assetId}/thumbnail`, {
          method: "PUT",
          headers: headers("image/webp"),
          body: webpBytes(10, 10),
        }),
      ]) {
        await expectErrorEnvelope(res, "unavailable");
        expect(res.headers.get("retry-after")).not.toBeNull();
      }

      await expectErrorEnvelope(
        await server.target.fetch("/v1/workspace/uploads", {
          method: "POST",
          headers: { origin: WEB_ORIGIN, "content-type": "application/json", "x-forwarded-for": freshIp() },
          body: JSON.stringify({ filename: "a.txt", contentType: "text/plain", sizeBytes: 1, sha256: "0".repeat(64) }),
        }),
        "unauthenticated",
      );
    } finally {
      await server.stop();
    }
  });

  test("18: thumbnail requests dropped mid-upload strand no reservation", async () => {
    // Server only: it aborts live HTTP requests and reads stranded reservation rows.
    if (target().name !== "server") return;
    const org = await freshOrg(target());
    const asset = await imageAsset(org.member, "webp");

    // Thirty uploads, each dropped after a growing delay (0 to 87 ms): some land, most are
    // cut off between the object store and the commit. The spawned task must finish or
    // compensate every one of them.
    for (let i = 0; i < 30; i++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), i * 3);
      try {
        await target().fetch(`${ASSETS_PATH}/${asset.id}/thumbnail`, {
          method: "PUT",
          headers: {
            cookie: `achilles_session=${org.member.cookie}`,
            origin: WEB_ORIGIN,
            "content-type": "image/webp",
            "x-forwarded-for": freshIp(),
          },
          body: webpBytes(320, 240),
          signal: controller.signal,
        });
      } catch {
        // The dropped request itself: the server-side task still owes a commit or a release.
      } finally {
        clearTimeout(timer);
      }
    }

    const deadline = Date.now() + 10_000;
    let stranded = -1;
    let reserved = -1;
    while (Date.now() < deadline) {
      stranded = await thumbnailReservationCount(target(), org.orgId);
      reserved = (await orgStorage(target(), org.orgId)).reservedBytes;
      if (stranded === 0 && reserved === 0) break;
      await Bun.sleep(100);
    }
    expect(stranded).toBe(0);
    expect(reserved).toBe(0);
  });

  test("18: a thumbnail in a full organization is 409 workspace_storage_limit_reached and leaves nothing", async () => {
    const org = await freshOrg(target());
    const asset = await imageAsset(org.member, "jpeg");
    await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT, 0, 0);

    await expectErrorEnvelope(
      await putThumbnail(target(), org.member, asset.id, webpBytes(320, 240), "image/webp"),
      "workspace_storage_limit_reached",
    );

    const [version] = await fileVersionsOf(target(), org.orgId, asset.id);
    expect(version?.thumbnailBlobId).toBeNull();
    expect(await thumbnailBlobCount(target(), org.orgId)).toBe(0);
    expect(await thumbnailReservationCount(target(), org.orgId)).toBe(0);
    expect((await orgStorage(target(), org.orgId)).reservedBytes).toBe(0);
  });

  test("18: a thumbnail succeeds once an expired reservation is pruned", async () => {
    const org = await freshOrg(target());
    const asset = await imageAsset(org.member, "jpeg");
    const [source] = await fileVersionsOf(target(), org.orgId, asset.id);
    const thumb = webpBytes(320, 240);
    await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT - thumb.length, 0, 1000);
    await insertExpiredReservation(target(), org.orgId, source?.blobId as string, 1000);

    const updated = await json<FileAsset>(
      await putThumbnail(target(), org.member, asset.id, thumb, "image/webp"),
      200,
    );
    expect(currentVersionOf(updated).hasThumbnail).toBe(true);
    expect((await orgStorage(target(), org.orgId)).reservedBytes).toBe(0);
  });

  test("16: attach succeeds after an expired reservation is pruned, for a blob without one", async () => {
    const org = await freshOrg(target());
    const dummy = await readyPlainBlob(target(), org.member, {
      filename: "dummy.txt",
      contentType: "text/plain",
      bytes: bytesOf("dummy-mark"),
    });
    const blob = await readyPlainBlob(target(), org.member, {
      filename: "real.txt",
      contentType: "text/plain",
      bytes: bytesOf("real-bytes-here"),
    });
    const size = blob.bytes.length;
    await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT - size, 0, 1000);
    await insertExpiredReservation(target(), org.orgId, dummy.blobId, 1000);

    await expectAttached(await attachRaw(target(), org.member, { blobId: blob.blobId }));
    expect((await orgStorage(target(), org.orgId)).reservedBytes).toBe(0);
  });

  test("16: attach consumes the blob's own expired reservation without a quota check", async () => {
    const org = await freshOrg(target());
    const ready = await readyPlainBlob(target(), org.member, {
      filename: "own.txt",
      contentType: "text/plain",
      bytes: bytesOf("own expired reservation"),
    });
    await insertExpiredReservation(target(), org.orgId, ready.blobId, ready.bytes.length);
    await setOrgStorage(target(), org.orgId, ORG_QUOTA_LIMIT, 0, 0);

    await expectAttached(await attachRaw(target(), org.member, { blobId: ready.blobId }));
    expect(await reservationSize(target(), org.orgId, ready.blobId)).toBeNull();
    expect(await refsRow(target(), org.orgId, ready.blobId)).toEqual({
      sizeBytes: ready.bytes.length,
      liveRefCount: 1,
      trashedRefCount: 0,
    });
  });

  test("21: cancelling a ready upload that was never attached releases its reservation and repeats as 204 (W4-41)", async () => {
    const org = await freshOrg(target());
    const bytes = bytesOf("never attached");
    const before = await orgStorage(target(), org.orgId);
    const ready = await readyWorkspaceBlob(target(), org.member, {
      filename: "orphan.txt",
      contentType: "text/plain",
      bytes,
    });
    expect((await orgStorage(target(), org.orgId)).reservedBytes).toBe(before.reservedBytes + bytes.length);

    const deleted = await api(target(), "DELETE", `/v1/blobs/${ready.blobId}`, { cookie: org.member.cookie });
    expect(deleted.status).toBe(204);
    expect(await reservationSize(target(), org.orgId, ready.blobId)).toBeNull();
    expect((await orgStorage(target(), org.orgId)).reservedBytes).toBe(before.reservedBytes);
    expect(await reclaimJobCount(target(), org.orgId, ready.blobId)).toBeGreaterThanOrEqual(1);

    // The row stays until the scheduled reclaim runs, and a repeat cancel is the same success
    // without releasing twice.
    expect((await api(target(), "GET", `/v1/blobs/${ready.blobId}`, { cookie: org.member.cookie })).status).toBe(200);
    expect((await api(target(), "DELETE", `/v1/blobs/${ready.blobId}`, { cookie: org.member.cookie })).status).toBe(204);
    expect((await orgStorage(target(), org.orgId)).reservedBytes).toBe(before.reservedBytes);
  });

  test("21: cancelling an attached blob is 409 conflict and changes nothing (W4-41)", async () => {
    const org = await freshOrg(target());
    const ready = await readyWorkspaceBlob(target(), org.member, {
      filename: "kept.txt",
      contentType: "text/plain",
      bytes: bytesOf("attached bytes"),
    });
    await expectAttached(await attachRaw(target(), org.member, { blobId: ready.blobId }));
    const before = await orgStorage(target(), org.orgId);

    await expectErrorEnvelope(
      await api(target(), "DELETE", `/v1/blobs/${ready.blobId}`, { cookie: org.member.cookie }),
      "conflict",
    );
    expect(await orgStorage(target(), org.orgId)).toEqual(before);
    expect(await reclaimJobCount(target(), org.orgId, ready.blobId)).toBe(0);
    expect((await api(target(), "GET", `/v1/blobs/${ready.blobId}`, { cookie: org.member.cookie })).status).toBe(200);
  });
});
