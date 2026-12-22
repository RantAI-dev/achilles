// Images in a Doc, registration: which bytes become an image, whose blob may be registered, and what
// the quota says. Both doors. Written before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { createAsset } from "./crdt-fixtures.ts";
import { joinedAs } from "./doc-comments-fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, type Person, person } from "./org-fixtures.ts";
import {
  bytesOf,
  expectCreatedUpload,
  initPlainBlob,
  ORG_QUOTA_LIMIT,
  orgStorage,
  padTo,
  pngBytes,
  reservationSize,
  setOrgStorage,
} from "./workspace-files-fixtures.ts";
import { trashAsset } from "./workspace-fixtures.ts";
import {
  docImage,
  downloadedBytes,
  FOUR_TYPES,
  imagesPath,
  lateFrameJpeg,
  ownerWithDoc,
  type Picture,
  plainImage,
  png,
  register,
  registered,
  setBlobSize,
} from "./workspace-asset-images-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(60_000);

const MAX_BLOB_BYTES = 26_214_400;
const UNKNOWN_ID = "01990000-0000-7000-8000-000000000000";

const NOT_IMAGES: (Picture & { why: string })[] = [
  { why: "SVG", filename: "logo.svg", contentType: "image/svg+xml", bytes: bytesOf('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>') },
  { why: "text named .png", filename: "notes.png", contentType: "image/png", bytes: bytesOf("not an image at all") },
  { why: "PDF", filename: "deck.pdf", contentType: "application/pdf", bytes: bytesOf("%PDF-1.7\n1 0 obj\n") },
  { why: "16385 px wide", ...png(16_385, 10) },
  { why: "16385 px tall", ...png(10, 16_385) },
  { why: "no width", ...png(0, 10) },
  { why: "a PNG cut inside its header", filename: "cut.png", contentType: "image/png", bytes: pngBytes(8, 8).slice(0, 14) },
];

describeContract("workspace-files", (target) => {
  test("JPEG, PNG, WebP and GIF register as 201 with their size and type, and download as their own bytes", async () => {
    const { owner, assetId } = await ownerWithDoc(target());
    for (const picture of FOUR_TYPES) {
      const blobId = await docImage(target(), owner, assetId, picture);
      expect(await registered(target(), owner, assetId, blobId), picture.filename).toEqual({
        blobId,
        width: picture.width,
        height: picture.height,
        contentType: picture.contentType,
        sizeBytes: picture.bytes.length,
      });
      expect(await downloadedBytes(target(), owner, assetId, blobId)).toEqual(picture.bytes);
    }
  });

  test("the answer names the sniffed type, and a side of exactly 16384 is accepted", async () => {
    const { owner, assetId } = await ownerWithDoc(target());
    const bytes = pngBytes(16_384, 16_384);
    const blobId = await plainImage(target(), owner, { filename: "scan.bin", contentType: "application/octet-stream", bytes });
    const image = await registered(target(), owner, assetId, blobId);
    expect([image.width, image.height, image.contentType]).toEqual([16_384, 16_384, "image/png"]);
  });

  test("a JPEG whose frame header lies past 64 KiB is read far enough to give its size", async () => {
    const { owner, assetId } = await ownerWithDoc(target());
    const bytes = lateFrameJpeg(4032, 3024);
    expect(bytes.length).toBeGreaterThan(65_536);
    const blobId = await docImage(target(), owner, assetId, { filename: "site.jpg", contentType: "image/jpeg", bytes });
    const image = await registered(target(), owner, assetId, blobId);
    expect([image.width, image.height, image.sizeBytes]).toEqual([4032, 3024, bytes.length]);
  });

  test("what is not a raster image of at most 16384 px is 400 on /blobId and reserves nothing", async () => {
    const { owner, assetId } = await ownerWithDoc(target());
    for (const picture of NOT_IMAGES) {
      const blobId = await plainImage(target(), owner, picture);
      const res = await register(target(), owner, assetId, blobId);
      const envelope = await expectErrorEnvelope(res, "invalid_request");
      expect((envelope.error.errors ?? []).map((error) => error.field), picture.why).toEqual(["/blobId"]);
      expect(await reservationSize(target(), owner.orgId, blobId), picture.why).toBeNull();
    }
  });

  test("an array body and a duplicated blobId are 400, and two bad ids are both named", async () => {
    const { owner, assetId } = await ownerWithDoc(target());
    const blobId = await plainImage(target(), owner);
    const raw = (rawBody: string) => api(target(), "POST", imagesPath(assetId), { cookie: owner.cookie, rawBody });
    const bodies: [string, string][] = [
      ["an array", JSON.stringify([blobId])],
      ["an array with a source", JSON.stringify([blobId, null])],
      ["a duplicated key", `{"blobId":"${blobId}","blobId":"${blobId}"}`],
    ];
    for (const [name, body] of bodies) {
      const res = await raw(body);
      expect(res.status, name).toBe(400);
      await expectErrorEnvelope(res, "invalid_request");
    }
    expect(await reservationSize(target(), owner.orgId, blobId)).toBeNull();

    const res = await raw(JSON.stringify({ blobId: "diagram", sourceAssetId: "notes" }));
    const envelope = await expectErrorEnvelope(res, "invalid_request");
    expect((envelope.error.errors ?? []).map((error) => error.field)).toEqual(["/blobId", "/sourceAssetId"]);
  });

  test("another person's blob, another org's blob and an unknown id are one and the same 404", async () => {
    const { owner, assetId } = await ownerWithDoc(target());
    const editor = await joinedAs(target(), owner, assetId, "editor");
    const stranger = await person(target(), "owner");
    const own = await plainImage(target(), editor);
    await registered(target(), editor, assetId, own);

    const ids = [await plainImage(target(), owner), await plainImage(target(), stranger), UNKNOWN_ID];
    const answers: string[] = [];
    for (const blobId of ids) {
      const envelope = await expectErrorEnvelope(await register(target(), editor, assetId, blobId), "not_found");
      answers.push(envelope.error.message);
    }
    expect(new Set(answers).size).toBe(1);
  });

  test("an upload that has not completed is 409 conflict", async () => {
    const { owner, assetId } = await ownerWithDoc(target());
    await registered(target(), owner, assetId, await plainImage(target(), owner));
    const res = await initPlainBlob(target(), owner, png(32, 32));
    const pending = (await expectCreatedUpload(target(), res, owner.orgId)).blob.id;
    await expectErrorEnvelope(await register(target(), owner, assetId, pending), "conflict");
  });

  test("a blob over the upload limit is 413, for an own upload and for a paste", async () => {
    const { owner, assetId } = await ownerWithDoc(target());
    const other = (await createAsset(target(), owner, "doc", "Site report")).id;
    const pasted = await plainImage(target(), owner);
    await registered(target(), owner, assetId, pasted);
    const own = await plainImage(target(), owner);
    await setBlobSize(target(), own, MAX_BLOB_BYTES + 1);
    await setBlobSize(target(), pasted, MAX_BLOB_BYTES + 1);

    await expectErrorEnvelope(await register(target(), owner, assetId, own), "payload_too_large");
    await expectErrorEnvelope(await register(target(), owner, other, pasted, assetId), "payload_too_large");
  });

  test("a second registration on the asset is 200 with the same body, reserved once and audited once", async () => {
    const { owner, assetId } = await ownerWithDoc(target());
    const editor = await joinedAs(target(), owner, assetId, "editor");
    const blobId = await plainImage(target(), owner);
    const first = await registered(target(), owner, assetId, blobId);
    expect(await registered(target(), owner, assetId, blobId, undefined, 200)).toEqual(first);
    // Another editor registering the image the asset already has needs no right to the blob.
    expect(await registered(target(), editor, assetId, blobId, undefined, 200)).toEqual(first);

    expect((await orgStorage(target(), owner.orgId)).reservedBytes).toBe(first.sizeBytes);
    const actions = await target().fixtures.auditActions(owner.orgId);
    expect(actions.filter((action) => action === "workspace.image_added")).toHaveLength(1);
  });

  test("registering a plain upload counts it once; an upload made for the document is not counted again", async () => {
    const { owner, assetId } = await ownerWithDoc(target());
    const picture = { ...png(), bytes: padTo(pngBytes(640, 480), 4096) };
    const plain = await plainImage(target(), owner, picture);
    expect((await orgStorage(target(), owner.orgId)).reservedBytes).toBe(0);
    await registered(target(), owner, assetId, plain);
    expect(await reservationSize(target(), owner.orgId, plain)).toBe(4096);

    const reserved = await docImage(target(), owner, assetId, picture);
    await registered(target(), owner, assetId, reserved);
    expect(await orgStorage(target(), owner.orgId)).toEqual({ activeBlobBytes: 0, trashedBlobBytes: 0, reservedBytes: 8192 });
    const storage = await json<{ usedBytes: number; activeBytes: number }>(
      await api(target(), "GET", "/v1/workspace/storage", { cookie: owner.cookie }),
      200,
    );
    expect([storage.usedBytes, storage.activeBytes]).toEqual([8192, 0]);
  });

  test("a full org is 409 and reserves nothing; an image that fits exactly is accepted", async () => {
    const { owner, assetId } = await ownerWithDoc(target());
    const picture = png();
    const blobId = await plainImage(target(), owner, picture);
    const size = picture.bytes.length;

    await setOrgStorage(target(), owner.orgId, ORG_QUOTA_LIMIT - size + 1, 0, 0);
    await expectErrorEnvelope(await register(target(), owner, assetId, blobId), "workspace_storage_limit_reached");
    expect(await reservationSize(target(), owner.orgId, blobId)).toBeNull();

    await setOrgStorage(target(), owner.orgId, ORG_QUOTA_LIMIT - size, 0, 0);
    await registered(target(), owner, assetId, blobId);
    expect(await reservationSize(target(), owner.orgId, blobId)).toBe(size);
  });

  test("a trashed document takes no new image, and Trash does not hide that from a second registration", async () => {
    const { owner, assetId } = await ownerWithDoc(target());
    const blobId = await plainImage(target(), owner);
    await registered(target(), owner, assetId, blobId);
    await trashAsset(target(), assetId);
    await expectErrorEnvelope(await register(target(), owner, assetId, blobId), "asset_trashed");
  });

  test("no session is 401 on both routes", async () => {
    const { owner, assetId } = await ownerWithDoc(target());
    const blobId = await plainImage(target(), owner);
    await registered(target(), owner, assetId, blobId);
    const nobody: Person | undefined = undefined;
    await expectErrorEnvelope(await register(target(), nobody, assetId, blobId), "unauthenticated");
    const path = `/v1/workspace/assets/${assetId}/images/${blobId}/download`;
    await expectErrorEnvelope(await api(target(), "GET", path), "unauthenticated");
  });
});
