// Acceptance for reading the content of one kept version, the preview before a restore, on both
// doors. Written before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { api, auditRows, json, type Person, person } from "./org-fixtures.ts";
import { type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { appendElement, createAsset, docOfState, ownedDoc, sharedWith, xmlOf } from "./crdt-fixtures.ts";
import { contentOf, edit, editText, fieldsOf, listVersions, nameLive, restore, versionsPath } from "./crdt-versions-fixtures.ts";
import { docImage, downloadedBytes, png, registered } from "./workspace-asset-images-fixtures.ts";
import { trashAsset } from "./workspace-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

const statePath = (assetId: string, versionId: string) => `${versionsPath(assetId)}/${versionId}/state`;

const read = (target: ContractTarget, who: Person | null, assetId: string, versionId: string) =>
  api(target, "GET", statePath(assetId, versionId), { cookie: who?.cookie });

/** The version printed as XML, after checking the answer's headers. */
async function versionText(target: ContractTarget, who: Person, assetId: string, versionId: string): Promise<string> {
  const res = await read(target, who, assetId, versionId);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/octet-stream");
  expect(res.headers.get("cache-control")).toBe("no-store");
  return xmlOf(docOfState(new Uint8Array(await res.arrayBuffer())));
}

describeContract("docs.versions", (target) => {
  test("a version holds the text of its moment, and the read and a refused restore change nothing", async () => {
    const { owner, asset } = await ownedDoc(target());
    await editText(target(), owner, asset.id, "Goals for the quarter");
    const first = await nameLive(target(), owner, asset.id, "First draft");
    const kept = await contentOf(target(), owner, asset.id);
    await editText(target(), owner, asset.id, "Budget");
    const replaced = await contentOf(target(), owner, asset.id);
    const listed = await listVersions(target(), owner, asset.id);
    const audited = await auditRows(target(), owner.orgId);

    expect(await versionText(target(), owner, asset.id, first.id)).toBe(kept);
    expect(await contentOf(target(), owner, asset.id)).toBe(replaced);
    expect(await listVersions(target(), owner, asset.id)).toEqual(listed);
    expect(await auditRows(target(), owner.orgId)).toEqual(audited);
    await editText(target(), owner, asset.id, "Hiring");
    const latest = await contentOf(target(), owner, asset.id);

    await expectErrorEnvelope(await restore(target(), owner, asset.id, first.id), "conflict");
    expect(await versionText(target(), owner, asset.id, first.id)).toBe(kept);
    expect(await contentOf(target(), owner, asset.id)).toBe(latest);
    expect(await listVersions(target(), owner, asset.id)).toEqual(listed);
    expect(await auditRows(target(), owner.orgId)).toEqual(audited);
  });

  test("a version of a document nobody edited is an empty document", async () => {
    const { owner, asset } = await ownedDoc(target());
    const { id } = await nameLive(target(), owner, asset.id, "Blank");
    expect(await versionText(target(), owner, asset.id, id)).toBe("");
  });

  test("only an editor of a live document reads it: 401, 404 for a stranger or in the trash, 403 for a viewer and a commenter", async () => {
    const { owner, asset } = await ownedDoc(target());
    const { id } = await nameLive(target(), owner, asset.id, "Kickoff");
    await expectErrorEnvelope(await read(target(), null, asset.id, id), "unauthenticated");
    const stranger = await person(target(), "member", owner.orgId);
    await expectErrorEnvelope(await read(target(), stranger, asset.id, id), "not_found");
    const outsider = await ownedDoc(target());
    await expectErrorEnvelope(await read(target(), outsider.owner, asset.id, id), "not_found");
    for (const role of ["viewer", "commenter"] as const) {
      const who = await sharedWith(target(), owner, asset.id, role);
      await expectErrorEnvelope(await read(target(), who, asset.id, id), "permission_denied");
    }
    const editor = await sharedWith(target(), owner, asset.id, "editor");
    expect(await versionText(target(), editor, asset.id, id)).toBe("");
    await trashAsset(target(), asset.id);
    await expectErrorEnvelope(await read(target(), owner, asset.id, id), "not_found");
  });

  test("a version that never existed or belongs to another document is 404, a malformed id is 400 on its own field", async () => {
    const { owner, asset } = await ownedDoc(target());
    const other = await createAsset(target(), owner, "doc", "Other plan");
    const elsewhere = await nameLive(target(), owner, other.id, "Elsewhere");
    const sheet = await createAsset(target(), owner, "sheet", "Forecast");
    await expectErrorEnvelope(await read(target(), owner, asset.id, Bun.randomUUIDv7()), "not_found");
    await expectErrorEnvelope(await read(target(), owner, asset.id, elsewhere.id), "not_found");
    await expectErrorEnvelope(await read(target(), owner, sheet.id, elsewhere.id), "not_found");
    const badVersion = await read(target(), owner, asset.id, "not-a-uuid");
    expect(fieldsOf(await expectErrorEnvelope(badVersion, "invalid_request"))).toEqual(["/versionId"]);
    const badAsset = await read(target(), owner, "not-a-uuid", elsewhere.id);
    expect(fieldsOf(await expectErrorEnvelope(badAsset, "invalid_request"))).toEqual(["/assetId"]);
    const both = await read(target(), owner, "not-a-uuid", "neither");
    expect(fieldsOf(await expectErrorEnvelope(both, "invalid_request"))).toEqual(["/assetId", "/versionId"]);
  });

  test("an image that only the old version still shows can be downloaded for its preview", async () => {
    const { owner, asset } = await ownedDoc(target());
    const picture = png();
    const blobId = await docImage(target(), owner, asset.id, picture);
    await registered(target(), owner, asset.id, blobId);
    await editText(target(), owner, asset.id, "Site plan");
    await edit(target(), owner, asset.id, (doc) => appendElement(doc, "image", { src: `/v1/blobs/${blobId}` }));
    const { id } = await nameLive(target(), owner, asset.id, "With the plan");
    await edit(target(), owner, asset.id, (doc) => doc.getXmlFragment("default").delete(1, 1));
    expect(await contentOf(target(), owner, asset.id)).not.toContain(blobId);

    expect(await versionText(target(), owner, asset.id, id)).toContain(blobId);
    expect(await downloadedBytes(target(), owner, asset.id, blobId)).toEqual(picture.bytes);
  });
});
