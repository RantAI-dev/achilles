// W4-6 acceptance for a Sheet on the document socket (handler behaviour 13): two editors, the seed as
// the first content, the write rule by role, and a value the schema refuses. Written by the test worker
// before the build; do not edit to make them pass.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import { type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, type Person, person } from "./org-fixtures.ts";
import {
  ASSETS,
  CRDT,
  docOfState,
  editOf,
  fetchState,
  join,
  type Joined,
  ownedDoc,
  sharedWith,
  TAG,
} from "./crdt-fixtures.ts";
import { nameLive, restore, type Restored } from "./crdt-versions-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

/** `sheet-seed.v1`: one sheet `s1` of rows r1 to r1000 and columns c1 to c26, by client id 1. */
const SEED_FILE = new URL("../../crates/achilles-sheets/tests/fixtures/sheet-seed.v1.bin", import.meta.url);

async function seed(): Promise<Uint8Array> {
  return new Uint8Array(await Bun.file(SEED_FILE).arrayBuffer());
}

type Batches = Y.Array<Y.Array<[string, unknown]>>;

function cellsOf(doc: Y.Doc): Batches {
  return doc.getMap<Y.Map<unknown>>("sheets").get("s1")!.get("cells") as Batches;
}

/** The cells of sheet `s1` by their `row:col` key; the last entry of a key wins. */
function cellValues(doc: Y.Doc): Record<string, unknown> {
  return Object.fromEntries(cellsOf(doc).toArray().flatMap((batch) => batch.toArray()));
}

/** Writes one cell the way a client does: one entry appended to the last batch of `cells`, or to a new
 * first one, because the seed has none. */
function writeCell(doc: Y.Doc, key: string, value: unknown): Uint8Array {
  return editOf(doc, () => {
    const batches = cellsOf(doc);
    if (batches.length === 0) batches.push([new Y.Array()]);
    batches.get(batches.length - 1).push([[key, value]]);
  });
}

/** Sends one update and waits for its ACK. */
async function send(who: Joined, update: Uint8Array): Promise<void> {
  who.socket.update(who.generation, update);
  await who.socket.next(TAG.ACK);
}

/** What a client does on an empty sheet: apply the seed and send exactly it, before its first edit. */
async function sendSeed(who: Joined): Promise<void> {
  const first = await seed();
  Y.applyUpdate(who.doc, first);
  await send(who, first);
}

async function stored(t: ContractTarget, who: Person, assetId: string): Promise<Y.Doc> {
  return docOfState((await fetchState(t, who, assetId)).update);
}

describeContract("crdt-sheet", (target) => {
  describe("13: a sheet on the document socket", () => {
    test("13: two editors seed an empty sheet at once, edit it, and both see both edits after they rejoin", async () => {
      const { owner, asset } = await ownedDoc(target(), "sheet");
      const a = await sharedWith(target(), owner, asset.id, "editor");
      const b = await sharedWith(target(), owner, asset.id, "editor");
      const A = await join(target(), a, asset.id);
      const B = await join(target(), b, asset.id);

      await sendSeed(A);
      await sendSeed(B);
      // Neither has applied the other's edit, so the two writes are concurrent.
      const fromA = writeCell(A.doc, "r1:c1", "from A");
      const fromB = writeCell(B.doc, "r2:c2", 42);
      await send(A, fromA);
      await send(B, fromB);
      A.socket.close();
      B.socket.close();
      await A.socket.closedWithin();
      await B.socket.closedWithin();

      for (const who of [a, b]) {
        const again = await join(target(), who, asset.id);
        expect(cellValues(again.doc)).toEqual({ "r1:c1": "from A", "r2:c2": 42 });
        again.socket.close();
      }
      expect(cellValues(await stored(target(), owner, asset.id))).toEqual({ "r1:c1": "from A", "r2:c2": 42 });
    });

    test("13: a viewer's edit closes 4403 and is not stored", async () => {
      const { owner, asset } = await ownedDoc(target(), "sheet");
      const editor = await sharedWith(target(), owner, asset.id, "editor");
      const viewer = await sharedWith(target(), owner, asset.id, "viewer");
      const E = await join(target(), editor, asset.id);
      await sendSeed(E);

      const V = await join(target(), viewer, asset.id);
      expect(V.sync.role).toBe("viewer");
      V.socket.update(V.generation, writeCell(V.doc, "r1:c1", "from a viewer"));
      await V.socket.expectClose(4403);
      expect(cellValues(await stored(target(), owner, asset.id))).toEqual({});
      E.socket.close();
    });

    test("13: a guest without a grant gets 404 not_found for the ticket and the state", async () => {
      const { owner, asset } = await ownedDoc(target(), "sheet");
      // The owner gets both, so the 404 below is the guest's and not a missing route.
      (await join(target(), owner, asset.id)).socket.close();
      const guest = await person(target(), "guest", owner.orgId);
      await expectErrorEnvelope(await api(target(), "POST", `${CRDT}/${asset.id}/ws-ticket`, { cookie: guest.cookie }), "not_found");
      await expectErrorEnvelope(await api(target(), "GET", `${CRDT}/${asset.id}/state`, { cookie: guest.cookie }), "not_found");
    });

    test("13: an invalid cell closes 4400 and is not stored", async () => {
      const { owner, asset } = await ownedDoc(target(), "sheet");
      const a = await sharedWith(target(), owner, asset.id, "editor");
      const b = await sharedWith(target(), owner, asset.id, "editor");
      const A = await join(target(), a, asset.id);
      await sendSeed(A);
      await send(A, writeCell(A.doc, "r1:c1", "kept"));

      const B = await join(target(), b, asset.id);
      // An empty string is not a cell: a cleared cell has no entry.
      B.socket.update(B.generation, writeCell(B.doc, "r2:c2", ""));
      await B.socket.expectClose(4400);

      await send(A, writeCell(A.doc, "r3:c3", true));
      expect(A.socket.history.filter((frame) => frame.tag === TAG.UPDATE)).toEqual([]);
      expect(cellValues(await stored(target(), owner, asset.id))).toEqual({ "r1:c1": "kept", "r3:c3": true });
      A.socket.close();
    });

    test("13: an empty sheet takes no other first content than the seed", async () => {
      const { owner, asset } = await ownedDoc(target(), "sheet");
      const A = await join(target(), owner, asset.id);
      A.socket.update(A.generation, editOf(A.doc, () => A.doc.getMap("settings").set("locale", "en-US")));
      await A.socket.expectClose(4400);
      expect((await stored(target(), owner, asset.id)).getMap("settings").size).toBe(0);
    });

    test("a restored version of a sheet has its old cells, closes the open sockets and takes new edits", async () => {
      const { owner, asset } = await ownedDoc(target(), "sheet");
      const A = await join(target(), owner, asset.id);
      await sendSeed(A);
      await send(A, writeCell(A.doc, "r1:c1", "January"));
      const first = await nameLive(target(), owner, asset.id, "First month");
      await send(A, writeCell(A.doc, "r1:c1", "February"));

      const done = await json<Restored>(await restore(target(), owner, asset.id, first.id), 200);
      expect(done.generation).toBe(2);
      await A.socket.expectClose(4409);
      expect(cellValues(await stored(target(), owner, asset.id))).toEqual({ "r1:c1": "January" });
      const again = await join(target(), owner, asset.id);
      await send(again, writeCell(again.doc, "r2:c1", 12));
      expect(cellValues(await stored(target(), owner, asset.id))).toEqual({ "r1:c1": "January", "r2:c1": 12 });
      again.socket.close();
    });

    test("a duplicated sheet starts with the cells of its source, and the two change apart", async () => {
      const { owner, asset } = await ownedDoc(target(), "sheet");
      const A = await join(target(), owner, asset.id);
      await sendSeed(A);
      await send(A, writeCell(A.doc, "r1:c1", "Rent"));
      const copy = await json<{ id: string }>(await api(target(), "POST", `${ASSETS}/${asset.id}/duplicate`, { cookie: owner.cookie, body: {} }), 201);

      const B = await join(target(), owner, copy.id);
      expect(cellValues(B.doc)).toEqual({ "r1:c1": "Rent" });
      await send(B, writeCell(B.doc, "r2:c1", "Water"));
      expect(cellValues(await stored(target(), owner, copy.id))).toEqual({ "r1:c1": "Rent", "r2:c1": "Water" });
      expect(cellValues(await stored(target(), owner, asset.id))).toEqual({ "r1:c1": "Rent" });
      A.socket.close();
      B.socket.close();
    });
  });
});
