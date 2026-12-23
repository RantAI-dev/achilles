// Acceptance for restoring a document version: the answer, what a connected and an offline client see,
// and what refuses it. Numbers in the test names are the behaviours of the plan. Written before the
// build; do not edit to make them pass.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import { EVIL_ORIGIN, WEB_ORIGIN } from "./fixtures.ts";
import { type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, auditRows, json, type Person, person } from "./org-fixtures.ts";
import { appendParagraph, CRDT, DocSocket, docTicket, editOf, fetchState, join, ownedDoc, sharedWith, trashAsset } from "./crdt-fixtures.ts";
import { contentOf, fieldsOf, joinAndWrite, listVersions, nameLive, type Version, versionsPath, write } from "./crdt-versions-fixtures.ts";

interface Restored {
  version: Version;
  generation: number;
  previousVersionId: string | null;
}

setDefaultTimeout(30_000);

const restorePath = (assetId: string, versionId: string) => `${versionsPath(assetId)}/${versionId}/restore`;

const send = (target: ContractTarget, who: Person | null, assetId: string, versionId: string, body: unknown = { expectedGeneration: 1 }) =>
  api(target, "POST", restorePath(assetId, versionId), { cookie: who?.cookie, body });

describeContract("crdt-versions", (target) => {
  describe("restore", () => {
    test("20, 21: the old text is live, the replaced state is a version, and an editor writes on", async () => {
      const { owner, asset } = await ownedDoc(target());
      const joined = await joinAndWrite(target(), owner, asset.id, "Goals for the quarter");
      const first = await nameLive(target(), owner, asset.id, "First draft");
      const before = await contentOf(target(), owner, asset.id);
      await write(joined, "Budget");
      const replaced = await contentOf(target(), owner, asset.id);

      const done = await json<Restored>(await send(target(), owner, asset.id, first.id), 200);
      expect(Object.keys(done).sort()).toEqual(["generation", "previousVersionId", "version"]);
      expect(done.generation).toBe(2);
      expect(done.version).toEqual({ ...first, isCurrent: true });
      await joined.socket.expectClose(4409);
      expect(await contentOf(target(), owner, asset.id)).toBe(before);

      const page = await listVersions(target(), owner, asset.id);
      expect(page.generation).toBe(2);
      expect(page.data.map((v) => [v.id, v.kind, v.isCurrent])).toEqual([
        [done.previousVersionId, "checkpoint", false],
        [first.id, "named", true],
      ]);

      const back = await json<Restored>(await send(target(), owner, asset.id, done.previousVersionId ?? "", { expectedGeneration: 2 }), 200);
      expect(back.previousVersionId).toBe(first.id);
      expect(await contentOf(target(), owner, asset.id)).toBe(replaced);
      const again = await join(target(), owner, asset.id);
      expect(again.generation).toBe(3);
      await write(again, "Hiring");
      expect(await contentOf(target(), owner, asset.id)).toContain("Hiring");
    });

    test("22: every connected client is closed with 4409, and a client of the old generation cannot bring its edits back", async () => {
      const { owner, asset } = await ownedDoc(target());
      const editor = await sharedWith(target(), owner, asset.id, "editor");
      const viewer = await sharedWith(target(), owner, asset.id, "viewer");
      const a = await joinAndWrite(target(), owner, asset.id, "Goals for the quarter");
      const first = await nameLive(target(), owner, asset.id, "First draft");
      const b = await join(target(), editor, asset.id);
      const c = await join(target(), viewer, asset.id);
      await write(b, "Budget");
      await json(await send(target(), owner, asset.id, first.id), 200);
      await Promise.all([a, b, c].map((joined) => joined.socket.expectClose(4409)));

      // An editor who was offline comes back with the old document and the old generation.
      const late = new DocSocket(`${CRDT}/${asset.id}/ws`, WEB_ORIGIN, target().openSocket);
      await late.opened;
      late.auth(await docTicket(target(), editor, asset.id));
      late.hello(1, Y.encodeStateVector(b.doc));
      late.update(1, editOf(b.doc, () => appendParagraph(b.doc, "Typed offline")));
      await late.expectClose(4409);
      const text = await contentOf(target(), owner, asset.id);
      expect(text).not.toContain("Typed offline");
      expect(text).not.toContain("Budget");
    });

    test("22: a client of the old generation that sends all its offline edits at once learns 4409 every time", async () => {
      const { owner, asset } = await ownedDoc(target());
      const a = await joinAndWrite(target(), owner, asset.id, "Goals for the quarter");
      const first = await nameLive(target(), owner, asset.id, "First draft");
      await json(await send(target(), owner, asset.id, first.id), 200);
      await a.socket.expectClose(4409);
      // The server refuses the HELLO while these are still on their way to it.
      const edits = Array.from({ length: 24 }, (_, i) => editOf(a.doc, () => appendParagraph(a.doc, `Typed offline ${i} `.repeat(4_000))));
      for (let round = 0; round < 10; round++) {
        const late = new DocSocket(`${CRDT}/${asset.id}/ws`, WEB_ORIGIN, target().openSocket);
        await late.opened;
        late.auth(await docTicket(target(), owner, asset.id));
        late.hello(1, Y.encodeStateVector(a.doc));
        for (const edit of edits) late.update(1, edit);
        await late.expectClose(4409);
      }
      expect(await contentOf(target(), owner, asset.id)).not.toContain("Typed offline");
    });

    test("18: a repeated restore is 409 and changes nothing, and a stale generation closes no socket", async () => {
      const { owner, asset } = await ownedDoc(target());
      const first = await nameLive(target(), owner, asset.id, "Kickoff");
      await json(await send(target(), owner, asset.id, first.id), 200);
      const joined = await joinAndWrite(target(), owner, asset.id, "Budget");
      const before = await listVersions(target(), owner, asset.id);
      await expectErrorEnvelope(await send(target(), owner, asset.id, first.id), "conflict");
      expect(await listVersions(target(), owner, asset.id)).toEqual(before);
      await write(joined, "Still connected");
      expect((await fetchState(target(), owner, asset.id)).generation).toBe(2);
    });

    test("18: a version that never existed or belongs to another document is 404 and closes no socket", async () => {
      const { owner, asset } = await ownedDoc(target());
      const other = await ownedDoc(target());
      const foreign = await nameLive(target(), other.owner, other.asset.id, "Elsewhere");
      const joined = await joinAndWrite(target(), owner, asset.id, "Budget");
      for (const versionId of [Bun.randomUUIDv7(), foreign.id]) {
        await expectErrorEnvelope(await send(target(), owner, asset.id, versionId), "not_found");
      }
      await write(joined, "Still connected");
    });

    test("17: a body without a whole generation of at least 1 is 400", async () => {
      const { owner, asset } = await ownedDoc(target());
      const first = await nameLive(target(), owner, asset.id, "Kickoff");
      for (const expectedGeneration of [0, -1]) {
        const res = await send(target(), owner, asset.id, first.id, { expectedGeneration });
        expect(fieldsOf(await expectErrorEnvelope(res, "invalid_request"))).toEqual(["/expectedGeneration"]);
      }
      for (const body of [{}, { expectedGeneration: "1" }, { expectedGeneration: 1.5 }, { expectedGeneration: 1, force: true }]) {
        await expectErrorEnvelope(await send(target(), owner, asset.id, first.id, body), "invalid_request");
      }
      const bad = await send(target(), owner, asset.id, "not-a-uuid");
      expect(fieldsOf(await expectErrorEnvelope(bad, "invalid_request"))).toEqual(["/versionId"]);
      expect((await listVersions(target(), owner, asset.id)).generation).toBe(1);
    });

    test("1, 3, 4: only an editor of a live document restores", async () => {
      const { owner, asset } = await ownedDoc(target());
      const { id } = await nameLive(target(), owner, asset.id, "Kickoff");
      await expectErrorEnvelope(await send(target(), null, asset.id, id), "unauthenticated");
      const headers = { cookie: `achilles_session=${owner.cookie}`, "content-type": "application/json", origin: EVIL_ORIGIN };
      const foreign = await target().fetch(restorePath(asset.id, id), { method: "POST", headers, body: JSON.stringify({ expectedGeneration: 1 }) });
      await expectErrorEnvelope(foreign, "permission_denied");
      const stranger = await person(target(), "member", owner.orgId);
      await expectErrorEnvelope(await send(target(), stranger, asset.id, id), "not_found");
      for (const role of ["viewer", "commenter"] as const) {
        const who = await sharedWith(target(), owner, asset.id, role);
        await expectErrorEnvelope(await send(target(), who, asset.id, id), "permission_denied");
      }
      expect((await listVersions(target(), owner, asset.id)).generation).toBe(1);
      const editor = await sharedWith(target(), owner, asset.id, "editor");
      await json(await send(target(), editor, asset.id, id), 200);
      await trashAsset(asset.id);
      await expectErrorEnvelope(await send(target(), owner, asset.id, id, { expectedGeneration: 2 }), "not_found");
    });

    test("25: a restore is audited once, on the asset", async () => {
      const { owner, asset } = await ownedDoc(target());
      const first = await nameLive(target(), owner, asset.id, "Kickoff");
      await joinAndWrite(target(), owner, asset.id, "Budget");
      await json(await send(target(), owner, asset.id, first.id), 200);
      const rows = (await auditRows(target(), owner.orgId)).filter((row) => row.action === "workspace.asset_version_restored");
      expect(rows.length).toBe(1);
      expect(rows[0]).toMatchObject({
        objectType: "asset",
        objectId: asset.id,
      });
    });
  });
});
