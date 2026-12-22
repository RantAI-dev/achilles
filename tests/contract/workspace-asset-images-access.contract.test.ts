// Images in a Doc, access: who may register and in what order the refusals come, paste between
// documents, who may download, and the copy. Both doors. Written before the build; do not edit to
// make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { createAsset, deleteGrant, grant, grantWithId } from "./crdt-fixtures.ts";
import { joinedAs } from "./doc-comments-fixtures.ts";
import { type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, type Person, person } from "./org-fixtures.ts";
import { trashAsset } from "./workspace-fixtures.ts";
import {
  docImage,
  downloadedBytes,
  downloadImage,
  ownerWithDoc,
  plainImage,
  png,
  register,
  registered,
  team,
} from "./workspace-asset-images-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(60_000);

const UNKNOWN_ID = "01990000-0000-7000-8000-000000000000";

type Code = "not_found" | "permission_denied" | "conflict" | "asset_trashed";

/** Each call is refused with its code. The blob is unknown, so the asset's answer has to come first. */
async function refused(target: ContractTarget, cases: [string, Person, string, Code][]): Promise<void> {
  for (const [name, who, assetId, code] of cases) {
    const res = await register(target, who, assetId, UNKNOWN_ID);
    expect(((await res.clone().json()) as { error: { code: string } }).error.code, name).toBe(code);
    await expectErrorEnvelope(res, code);
  }
}

describeContract("workspace-files", (target) => {
  test("unseen is 404, a viewer or commenter 403, another kind 409, and Trash comes last", async () => {
    const { owner, editor, commenter, viewer, assetId } = await team(target());
    const outsider = await person(target(), "member", owner.orgId);
    const sheet = (await createAsset(target(), owner, "sheet", "Budget")).id;
    await grant(target(), owner, sheet, viewer, "viewer");
    await registered(target(), editor, assetId, await plainImage(target(), editor));

    await refused(target(), [
      ["a member without a grant", outsider, assetId, "not_found"],
      ["an unknown asset", owner, UNKNOWN_ID, "not_found"],
      ["a viewer", viewer, assetId, "permission_denied"],
      ["a commenter", commenter, assetId, "permission_denied"],
      ["a viewer of a sheet", viewer, sheet, "permission_denied"],
      ["the owner of a sheet", owner, sheet, "conflict"],
    ]);
    await trashAsset(target(), assetId);
    await trashAsset(target(), sheet);
    await refused(target(), [
      ["a member without a grant, trashed", outsider, assetId, "not_found"],
      ["a viewer, trashed", viewer, assetId, "permission_denied"],
      ["an editor, trashed", editor, assetId, "asset_trashed"],
      ["the owner of a trashed sheet", owner, sheet, "conflict"],
    ]);
    await expectErrorEnvelope(await downloadImage(target(), owner, sheet, UNKNOWN_ID), "conflict");
  });

  test("a guest needs a grant: an editor guest registers, a viewer guest only downloads", async () => {
    const { owner, assetId } = await ownerWithDoc(target());
    const [stranger, writer, reader] = await Promise.all(
      [0, 1, 2].map(() => person(target(), "guest", owner.orgId)),
    );
    await grant(target(), owner, assetId, writer, "editor");
    await grant(target(), owner, assetId, reader, "viewer");
    const blobId = await docImage(target(), writer, assetId);
    await registered(target(), writer, assetId, blobId);

    expect(await downloadedBytes(target(), reader, assetId, blobId)).toEqual(png().bytes);
    await refused(target(), [
      ["a guest without a grant", stranger, assetId, "not_found"],
      ["a viewer guest", reader, assetId, "permission_denied"],
    ]);
    await expectErrorEnvelope(await downloadImage(target(), stranger, assetId, blobId), "not_found");
  });

  test("the owner of a document in a Space who may no longer edit that Space is 403", async () => {
    const { owner: admin } = await ownerWithDoc(target());
    const author = await person(target(), "member", admin.orgId);
    const space = await json<{ id: string }>(
      await api(target(), "POST", "/v1/workspace/spaces", {
        cookie: admin.cookie,
        body: { name: "Site reports", visibility: "private", defaultAccess: "view" },
      }),
      201,
    );
    const setRole = async (role: "manager" | "member") => {
      const path = `/v1/workspace/spaces/${space.id}/members/${author.userId}`;
      const res = await api(target(), "PUT", path, { cookie: admin.cookie, body: { role } });
      expect(res.ok).toBe(true);
    };
    await setRole("manager");
    const made = await json<{ id: string }>(
      await api(target(), "POST", "/v1/workspace/assets", {
        cookie: author.cookie,
        body: { kind: "doc", title: "Weekly site report", spaceId: space.id },
      }),
      201,
    );
    const blobId = await plainImage(target(), author);
    await registered(target(), author, made.id, blobId);

    await setRole("member");
    await expectErrorEnvelope(await register(target(), author, made.id, blobId), "permission_denied");
    expect(await downloadedBytes(target(), author, made.id, blobId)).toEqual(png().bytes);
  });

  test("a paste needs a live document the caller can view that has the image", async () => {
    const { owner, assetId: source } = await ownerWithDoc(target());
    const blobId = await docImage(target(), owner, source);
    const image = await registered(target(), owner, source, blobId);
    const reader = await joinedAs(target(), owner, source, "viewer");
    const stranger = await person(target(), "member", owner.orgId);
    const [mine, again, theirs] = [
      (await createAsset(target(), reader, "doc", "My notes")).id,
      (await createAsset(target(), reader, "doc", "My second notes")).id,
      (await createAsset(target(), stranger, "doc", "Their notes")).id,
    ];
    const bare = (await createAsset(target(), reader, "doc", "No image here")).id;
    const sheet = (await createAsset(target(), reader, "sheet", "Budget")).id;

    expect(await registered(target(), reader, mine, blobId, source)).toEqual(image);
    expect(await downloadedBytes(target(), reader, mine, blobId)).toEqual(png().bytes);

    const cases: [string, Person, string, string | undefined][] = [
      ["no view on the source", stranger, theirs, source],
      ["no source named, though the caller views one", reader, again, undefined],
      ["the source does not have it", reader, again, bare],
      ["the source is a sheet", reader, again, sheet],
      ["the source is unknown", reader, again, UNKNOWN_ID],
    ];
    for (const [name, who, into, from] of cases) {
      const res = await register(target(), who, into, blobId, from);
      expect(res.status, name).toBe(404);
      await expectErrorEnvelope(res, "not_found");
    }
    await trashAsset(target(), source);
    await expectErrorEnvelope(await register(target(), reader, again, blobId, source), "not_found");
  });

  test("a viewer downloads a registered image until the grant is revoked", async () => {
    const { owner, assetId } = await ownerWithDoc(target());
    const reader = await person(target(), "member", owner.orgId);
    const grantId = await grantWithId(target(), owner, assetId, reader, "viewer");
    const blobId = await docImage(target(), owner, assetId);
    await registered(target(), owner, assetId, blobId);
    expect(await downloadedBytes(target(), reader, assetId, blobId)).toEqual(png().bytes);

    await deleteGrant(target(), owner, assetId, grantId);
    await expectErrorEnvelope(await downloadImage(target(), reader, assetId, blobId), "not_found");
  });

  test("every id that is not registered on this document is the same 404; a trashed document is 409", async () => {
    const { owner, assetId } = await ownerWithDoc(target());
    const other = (await createAsset(target(), owner, "doc", "Release notes")).id;
    const stranger = await person(target(), "owner");
    const blobId = await docImage(target(), owner, assetId);
    await registered(target(), owner, assetId, blobId);
    const elsewhere = await docImage(target(), owner, other);
    await registered(target(), owner, other, elsewhere);

    const answers: string[] = [];
    for (const id of [await plainImage(target(), owner), await plainImage(target(), stranger), elsewhere, UNKNOWN_ID]) {
      const envelope = await expectErrorEnvelope(await downloadImage(target(), owner, assetId, id), "not_found");
      answers.push(envelope.error.message);
    }
    expect(new Set(answers).size).toBe(1);

    await trashAsset(target(), assetId);
    await expectErrorEnvelope(await downloadImage(target(), owner, assetId, blobId), "asset_trashed");
  });

  test("a slide takes images as a doc does", async () => {
    const { editor, viewer, assetId } = await team(target(), "slide");
    const blobId = await docImage(target(), editor, assetId);
    await registered(target(), editor, assetId, blobId);
    expect(await downloadedBytes(target(), viewer, assetId, blobId)).toEqual(png().bytes);
  });

  test("a copy keeps the images, and its owner downloads them without access to the source", async () => {
    const { owner, assetId } = await ownerWithDoc(target());
    const reader = await person(target(), "member", owner.orgId);
    const grantId = await grantWithId(target(), owner, assetId, reader, "viewer");
    const blobId = await docImage(target(), owner, assetId);
    await registered(target(), owner, assetId, blobId);

    const copy = await json<{ id: string }>(
      await api(target(), "POST", `/v1/workspace/assets/${assetId}/duplicate`, { cookie: reader.cookie, body: {} }),
      201,
    );
    await deleteGrant(target(), owner, assetId, grantId);
    expect(await downloadedBytes(target(), reader, copy.id, blobId)).toEqual(png().bytes);
    await expectErrorEnvelope(await downloadImage(target(), reader, assetId, blobId), "not_found");
  });
});
