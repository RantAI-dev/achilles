// Acceptance for what document sockets see of a restore, on the server: the demo has no document socket
// yet. What a restore answers and what refuses it runs on both doors in crdt-versions-restore. Numbers
// in the test names are the behaviours of the plan. Written before the build; do not edit to make them pass.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import { WEB_ORIGIN } from "./fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json } from "./org-fixtures.ts";
import { appendParagraph, CRDT, DocSocket, docTicket, editOf, fetchState, join, ownedDoc, sharedWith } from "./crdt-fixtures.ts";
import { contentOf, joinAndWrite, listVersions, nameLive, restore, type Restored, versionsPath, write } from "./crdt-versions-fixtures.ts";

setDefaultTimeout(30_000);

describeContract("crdt-versions", (target) => {
  describe("restore", () => {
    test("20, 21: the old text is live, the replaced state is a version, and an editor writes on", async () => {
      const { owner, asset } = await ownedDoc(target());
      const joined = await joinAndWrite(target(), owner, asset.id, "Goals for the quarter");
      const first = await nameLive(target(), owner, asset.id, "First draft");
      const before = await contentOf(target(), owner, asset.id);
      await write(joined, "Budget");
      const replaced = await contentOf(target(), owner, asset.id);

      const done = await json<Restored>(await restore(target(), owner, asset.id, first.id), 200);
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

      const back = await json<Restored>(await restore(target(), owner, asset.id, done.previousVersionId ?? "", { expectedGeneration: 2 }), 200);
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
      await json(await restore(target(), owner, asset.id, first.id), 200);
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
      await json(await restore(target(), owner, asset.id, first.id), 200);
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
      await json(await restore(target(), owner, asset.id, first.id), 200);
      const joined = await joinAndWrite(target(), owner, asset.id, "Budget");
      const before = await listVersions(target(), owner, asset.id);
      await expectErrorEnvelope(await restore(target(), owner, asset.id, first.id), "conflict");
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
        await expectErrorEnvelope(await restore(target(), owner, asset.id, versionId), "not_found");
      }
      await write(joined, "Still connected");
    });

    test("12: naming a version and reading its content keep connected editors connected", async () => {
      const { owner, asset } = await ownedDoc(target());
      const joined = await joinAndWrite(target(), owner, asset.id, "Goals");
      const { id } = await nameLive(target(), owner, asset.id, "First draft");
      await write(joined, "Budget");
      const read = await api(target(), "GET", `${versionsPath(asset.id)}/${id}/state`, { cookie: owner.cookie });
      expect(read.status).toBe(200);
      await write(joined, "Hiring");
      expect((await listVersions(target(), owner, asset.id)).generation).toBe(joined.generation);
      joined.socket.close();
    });
  });
});
