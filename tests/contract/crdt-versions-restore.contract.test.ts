// Acceptance for restoring a document version, on both doors: what it answers, what it leaves behind and
// what refuses it. What open sockets see is in crdt-restore. Numbers in the test names are the behaviours
// of the plan. Written before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { EVIL_ORIGIN } from "./fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { auditRows, json, person } from "./org-fixtures.ts";
import { fetchState, ownedDoc, sharedWith } from "./crdt-fixtures.ts";
import { contentOf, editText, fieldsOf, listVersions, nameLive, restore, type Restored, versionsPath } from "./crdt-versions-fixtures.ts";
import { trashAsset } from "./workspace-fixtures.ts";

setDefaultTimeout(30_000);

describeContract("docs.versions", (target) => {
  test("20, 21: the old text is live, the replaced state is a version, and restoring that one brings it back", async () => {
    const { owner, asset } = await ownedDoc(target());
    await editText(target(), owner, asset.id, "Goals for the quarter");
    const first = await nameLive(target(), owner, asset.id, "First draft");
    const before = await contentOf(target(), owner, asset.id);
    await editText(target(), owner, asset.id, "Budget");
    const replaced = await contentOf(target(), owner, asset.id);

    const done = await json<Restored>(await restore(target(), owner, asset.id, first.id), 200);
    expect(Object.keys(done).sort()).toEqual(["generation", "previousVersionId", "version"]);
    expect(done.generation).toBe(2);
    expect(done.version).toEqual({ ...first, isCurrent: true });
    expect(await contentOf(target(), owner, asset.id)).toBe(before);
    expect((await fetchState(target(), owner, asset.id)).generation).toBe(2);
    const page = await listVersions(target(), owner, asset.id);
    expect(page.generation).toBe(2);
    expect(page.data.map((v) => [v.id, v.kind, v.name, v.isCurrent])).toEqual([
      [done.previousVersionId, "checkpoint", null, false],
      [first.id, "named", "First draft", true],
    ]);

    const back = await json<Restored>(await restore(target(), owner, asset.id, done.previousVersionId ?? "", { expectedGeneration: 2 }), 200);
    expect(back.generation).toBe(3);
    // Nothing was written after the restore, so the replaced state is the named version itself.
    expect(back.previousVersionId).toBe(first.id);
    expect(await contentOf(target(), owner, asset.id)).toBe(replaced);
    await editText(target(), owner, asset.id, "Hiring");
    expect(await contentOf(target(), owner, asset.id)).toContain("Hiring");
  });

  test("18: a repeated restore is 409 and changes nothing", async () => {
    const { owner, asset } = await ownedDoc(target());
    const first = await nameLive(target(), owner, asset.id, "Kickoff");
    await json(await restore(target(), owner, asset.id, first.id), 200);
    await editText(target(), owner, asset.id, "Budget");
    const before = await listVersions(target(), owner, asset.id);
    const content = await contentOf(target(), owner, asset.id);
    await expectErrorEnvelope(await restore(target(), owner, asset.id, first.id), "conflict");
    expect(await listVersions(target(), owner, asset.id)).toEqual(before);
    expect(await contentOf(target(), owner, asset.id)).toBe(content);
  });

  test("18: a version that never existed or belongs to another document is 404 and changes nothing", async () => {
    const { owner, asset } = await ownedDoc(target());
    const other = await ownedDoc(target());
    const foreign = await nameLive(target(), other.owner, other.asset.id, "Elsewhere");
    await editText(target(), owner, asset.id, "Budget");
    for (const versionId of [Bun.randomUUIDv7(), foreign.id]) {
      await expectErrorEnvelope(await restore(target(), owner, asset.id, versionId), "not_found");
    }
    expect((await listVersions(target(), owner, asset.id)).generation).toBe(1);
    expect(await contentOf(target(), owner, asset.id)).toContain("Budget");
  });

  test("17: a body without a whole generation of at least 1 is 400", async () => {
    const { owner, asset } = await ownedDoc(target());
    const first = await nameLive(target(), owner, asset.id, "Kickoff");
    for (const expectedGeneration of [0, -1]) {
      const res = await restore(target(), owner, asset.id, first.id, { expectedGeneration });
      expect(fieldsOf(await expectErrorEnvelope(res, "invalid_request"))).toEqual(["/expectedGeneration"]);
    }
    for (const body of [{}, { expectedGeneration: "1" }, { expectedGeneration: 1.5 }, { expectedGeneration: 1, force: true }]) {
      await expectErrorEnvelope(await restore(target(), owner, asset.id, first.id, body), "invalid_request");
    }
    const bad = await restore(target(), owner, asset.id, "not-a-uuid");
    expect(fieldsOf(await expectErrorEnvelope(bad, "invalid_request"))).toEqual(["/versionId"]);
    const both = await restore(target(), owner, "neither", "not-a-uuid");
    expect(fieldsOf(await expectErrorEnvelope(both, "invalid_request"))).toEqual(["/assetId", "/versionId"]);
    expect((await listVersions(target(), owner, asset.id)).generation).toBe(1);
  });

  test("1, 3, 4: only an editor of a live document restores", async () => {
    const { owner, asset } = await ownedDoc(target());
    const { id } = await nameLive(target(), owner, asset.id, "Kickoff");
    await expectErrorEnvelope(await restore(target(), null, asset.id, id), "unauthenticated");
    const headers = { cookie: `achilles_session=${owner.cookie}`, "content-type": "application/json", origin: EVIL_ORIGIN };
    const foreign = await target().fetch(`${versionsPath(asset.id)}/${id}/restore`, { method: "POST", headers, body: JSON.stringify({ expectedGeneration: 1 }) });
    await expectErrorEnvelope(foreign, "permission_denied");
    const stranger = await person(target(), "member", owner.orgId);
    await expectErrorEnvelope(await restore(target(), stranger, asset.id, id), "not_found");
    for (const role of ["viewer", "commenter"] as const) {
      const who = await sharedWith(target(), owner, asset.id, role);
      await expectErrorEnvelope(await restore(target(), who, asset.id, id), "permission_denied");
    }
    expect((await listVersions(target(), owner, asset.id)).generation).toBe(1);
    const editor = await sharedWith(target(), owner, asset.id, "editor");
    await json(await restore(target(), editor, asset.id, id), 200);
    await trashAsset(target(), asset.id);
    await expectErrorEnvelope(await restore(target(), owner, asset.id, id, { expectedGeneration: 2 }), "not_found");
  });

  test("25: a restore is audited once, on the asset", async () => {
    const { owner, asset } = await ownedDoc(target());
    const first = await nameLive(target(), owner, asset.id, "Kickoff");
    await editText(target(), owner, asset.id, "Budget");
    await json(await restore(target(), owner, asset.id, first.id), 200);
    const rows = (await auditRows(target(), owner.orgId)).filter((row) => row.action === "workspace.asset_version_restored");
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({
      objectType: "asset",
      objectId: asset.id,
    });
  });
});
