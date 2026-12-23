// Version history of Drive files, on both targets. So far the thumbnail rule: a picture is sent
// with `versionId`, the version the browser drew it from, and lands only while that version is the
// current one. Written before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope, type ContractTarget } from "./harness.ts";
import { json, type Person } from "./org-fixtures.ts";
import { imageFile, putVersionThumbnail } from "./workspace-file-versions-fixtures.ts";
import {
  currentVersionOf,
  fileVersionsOf,
  freshOrg,
  hasThumbnailOf,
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
