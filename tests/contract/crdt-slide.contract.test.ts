// W4-7 acceptance for a deck on the document socket (docs/slides.md): two editors, deletes by flag,
// the write rule by role, values and first content the server refuses, pictures, restore, duplicate
// and revocation. Written before the handler was registered; do not edit to make them pass.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import { type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, type Person, person } from "./org-fixtures.ts";
import {
  ASSETS,
  CRDT,
  createAsset,
  decodeUpdateFrame,
  docOfState,
  editOf,
  fetchState,
  grantWithId,
  join,
  type Joined,
  ownedDoc,
  sameState,
  setGrantRole,
  sharedWith,
  TAG,
} from "./crdt-fixtures.ts";
import { nameLive, restore, type Restored } from "./crdt-versions-fixtures.ts";
import { docImage, downloadedBytes, png, registered } from "./workspace-asset-images-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

/** `slide-seed.v1`: master `m`, layouts `l1` to `l6` and the title slide `s1`, by client id 1. */
const SEED_FILE = new URL("../../crates/achilles-slides/tests/fixtures/slide-seed.v1.bin", import.meta.url);

async function seed(): Promise<Uint8Array> {
  return new Uint8Array(await Bun.file(SEED_FILE).arrayBuffer());
}

type Shared = Y.Map<unknown>;

const pagesOf = (doc: Y.Doc) => doc.getMap<Shared>("pages");
const pageOf = (doc: Y.Doc, page: string) => pagesOf(doc).get(page)!;
const elementsOf = (doc: Y.Doc, page: string) => pageOf(doc, page).get("elements") as Y.Map<Shared>;
const elementOf = (doc: Y.Doc, page: string, element: string) => elementsOf(doc, page).get(element)!;
const titleOf = (doc: Y.Doc, page = "s1") => elementOf(doc, page, "title").get("body") as Y.XmlFragment;

/** The slides that are not deleted, by position and then id. */
function slidesOf(doc: Y.Doc): string[] {
  const order = (a: [string, Shared], b: [string, Shared]) => {
    const [left, right] = [`${a[1].get("pos") as string} ${a[0]}`, `${b[1].get("pos") as string} ${b[0]}`];
    return left < right ? -1 : 1;
  };
  return [...pagesOf(doc).entries()]
    .filter(([, page]) => page.get("type") === "slide" && page.get("deleted") !== true)
    .sort(order)
    .map(([id]) => id);
}

/** Types at the end of the title of a slide, as the editor does. */
function typeTitle(doc: Y.Doc, words: string, page = "s1"): Uint8Array {
  return editOf(doc, () => {
    const paragraph = titleOf(doc, page).get(0) as Y.XmlElement;
    if (paragraph.length === 0) paragraph.insert(0, [new Y.XmlText()]);
    const run = paragraph.get(0) as Y.XmlText;
    run.insert(run.length, words);
  });
}

const FRAME = [914_400, 914_400, 9_144_000, 1_828_800];

/** Moves the title of `s1`, a placeholder without a frame of its own: the frame is written once. */
function moveTitle(doc: Y.Doc): Uint8Array {
  return editOf(doc, () => elementOf(doc, "s1", "title").set("frame", FRAME));
}

function emptyBody(): Y.XmlFragment {
  const body = new Y.XmlFragment();
  body.insert(0, [new Y.XmlElement("paragraph")]);
  return body;
}

/** A new thing by W1: made complete and deleted, then shown by deleting the flag. */
function made(doc: Y.Doc, into: () => Y.Map<Shared>, id: string, entries: [string, unknown][]): Uint8Array[] {
  const build = editOf(doc, () => {
    const thing = new Y.Map<unknown>();
    into().set(id, thing);
    for (const [key, value] of [...entries, ["deleted", true] as const]) thing.set(key, value);
  });
  return [build, editOf(doc, () => into().get(id)!.delete("deleted"))];
}

function newSlide(doc: Y.Doc, id: string, pos: string): Uint8Array[] {
  return made(doc, () => pagesOf(doc), id, [
    ["type", "slide"],
    ["pos", pos],
    ["parent", "l2"],
    ["notes", emptyBody()],
    ["elements", new Y.Map()],
  ]);
}

/** A picture element on `s1` that shows the entry `image` of `images`. */
function newPicture(doc: Y.Doc, id: string, image: string): Uint8Array[] {
  return made(doc, () => elementsOf(doc, "s1"), id, [
    ["kind", "image"],
    ["pos", "e"],
    ["frame", FRAME],
    ["image", image],
  ]);
}

/** The entry of `images` for a registered blob, written once. */
function imageEntry(doc: Y.Doc, id: string, blobId: string): Uint8Array {
  return editOf(doc, () => doc.getMap("images").set(id, [`/v1/blobs/${blobId}`, 640, 480]));
}

/** Sends each update in order and waits for its ACK. */
async function send(who: Joined, ...updates: Uint8Array[]): Promise<void> {
  for (const update of updates) {
    who.socket.update(who.generation, update);
    await who.socket.next(TAG.ACK);
  }
}

/** Applies what the server relays from the others until `holds`; `next` throws when nothing comes. */
async function receiveUntil(who: Joined, holds: () => boolean): Promise<void> {
  while (!holds()) Y.applyUpdate(who.doc, decodeUpdateFrame((await who.socket.next(TAG.UPDATE)).body).update);
}

/** What a client does on an empty deck: apply the seed and send exactly it, before its first edit. */
async function sendSeed(who: Joined): Promise<void> {
  const first = await seed();
  Y.applyUpdate(who.doc, first);
  await send(who, first);
}

async function stored(t: ContractTarget, who: Person, assetId: string): Promise<Y.Doc> {
  return docOfState((await fetchState(t, who, assetId)).update);
}

/** A new deck with the seed stored and its owner joined. */
async function seededDeck(t: ContractTarget) {
  const { owner, asset } = await ownedDoc(t, "slide");
  const A = await join(t, owner, asset.id);
  await sendSeed(A);
  return { owner, asset, A };
}

/** Uploads a picture to the deck, registers it and writes its entry and one element that shows it. */
async function addPicture(t: ContractTarget, owner: Person, assetId: string, who: Joined): Promise<string> {
  const blobId = await docImage(t, owner, assetId);
  await registered(t, owner, assetId, blobId);
  await send(who, imageEntry(who.doc, "picture001", blobId), ...newPicture(who.doc, "element001", "picture001"));
  return blobId;
}

describeContract("crdt-slide", (target) => {
  describe("a deck on the document socket", () => {
    test("two editors seed an empty deck at once, one moves an object while the other types in it, and both see both", async () => {
      const { owner, asset } = await ownedDoc(target(), "slide");
      const a = await sharedWith(target(), owner, asset.id, "editor");
      const b = await sharedWith(target(), owner, asset.id, "editor");
      const A = await join(target(), a, asset.id);
      const B = await join(target(), b, asset.id);
      const first = await seed();
      Y.applyUpdate(A.doc, first);
      Y.applyUpdate(B.doc, first);
      A.socket.update(A.generation, first);
      B.socket.update(B.generation, first);
      await A.socket.next(TAG.ACK);
      await B.socket.next(TAG.ACK);

      // Neither has applied the other's edit, so the two writes are concurrent.
      const fromA = moveTitle(A.doc);
      const fromB = typeTitle(B.doc, "Quarterly plan");
      await send(A, fromA);
      await send(B, fromB);
      await receiveUntil(A, () => titleOf(A.doc).toString().includes("Quarterly plan"));
      await receiveUntil(B, () => elementOf(B.doc, "s1", "title").has("frame"));
      for (const doc of [A.doc, B.doc]) {
        expect(elementOf(doc, "s1", "title").get("frame")).toEqual(FRAME);
        expect(titleOf(doc).toString()).toBe("<paragraph>Quarterly plan</paragraph>");
      }
      expect(sameState(A.doc, B.doc)).toBe(true);
      A.socket.close();
      B.socket.close();
      await A.socket.closedWithin();
      await B.socket.closedWithin();

      const whole = await stored(target(), owner, asset.id);
      for (const who of [a, b]) {
        const again = await join(target(), who, asset.id);
        expect(elementOf(again.doc, "s1", "title").get("frame")).toEqual(FRAME);
        expect(titleOf(again.doc).toString()).toBe("<paragraph>Quarterly plan</paragraph>");
        expect(sameState(again.doc, whole)).toBe(true);
        again.socket.close();
      }
    });

    test("two people insert a slide at the same place at once: both are there, in the same order", async () => {
      const { owner, asset, A } = await seededDeck(target());
      const editor = await sharedWith(target(), owner, asset.id, "editor");
      const B = await join(target(), editor, asset.id);
      const fromA = newSlide(A.doc, "slideFromA1", "e");
      const fromB = newSlide(B.doc, "slideFromB1", "e");
      await send(A, ...fromA);
      await send(B, ...fromB);
      A.socket.close();
      B.socket.close();

      const expected = ["s1", "slideFromA1", "slideFromB1"];
      for (const who of [owner, editor]) {
        const again = await join(target(), who, asset.id);
        expect(slidesOf(again.doc)).toEqual(expected);
        again.socket.close();
      }
      expect(slidesOf(await stored(target(), owner, asset.id))).toEqual(expected);
    });

    test("a slide deleted while another types on it keeps the text for when the flag is taken back", async () => {
      const { owner, asset, A } = await seededDeck(target());
      const editor = await sharedWith(target(), owner, asset.id, "editor");
      const B = await join(target(), editor, asset.id);
      const removed = editOf(A.doc, () => pageOf(A.doc, "s1").set("deleted", true));
      const typed = typeTitle(B.doc, "Still here");
      await send(A, removed);
      await send(B, typed);
      expect(slidesOf(await stored(target(), owner, asset.id))).toEqual([]);

      await send(A, editOf(A.doc, () => pageOf(A.doc, "s1").delete("deleted")));
      const back = await stored(target(), owner, asset.id);
      expect(slidesOf(back)).toEqual(["s1"]);
      expect(titleOf(back).toString()).toBe("<paragraph>Still here</paragraph>");
      A.socket.close();
      B.socket.close();
    });

    test("a viewer's edit closes 4403 and is not stored", async () => {
      const { owner, asset, A } = await seededDeck(target());
      const viewer = await sharedWith(target(), owner, asset.id, "viewer");
      const V = await join(target(), viewer, asset.id);
      expect(V.sync.role).toBe("viewer");
      V.socket.update(V.generation, typeTitle(V.doc, "from a viewer"));
      await V.socket.expectClose(4403);
      expect(titleOf(await stored(target(), owner, asset.id)).toString()).toBe("<paragraph></paragraph>");
      A.socket.close();
    });

    test("a guest without a grant gets 404 not_found for the ticket and the state", async () => {
      const { owner, asset } = await ownedDoc(target(), "slide");
      // The owner gets both, so the 404 below is the guest's and not a missing route.
      (await join(target(), owner, asset.id)).socket.close();
      const guest = await person(target(), "guest", owner.orgId);
      await expectErrorEnvelope(await api(target(), "POST", `${CRDT}/${asset.id}/ws-ticket`, { cookie: guest.cookie }), "not_found");
      await expectErrorEnvelope(await api(target(), "GET", `${CRDT}/${asset.id}/state`, { cookie: guest.cookie }), "not_found");
    });

    test("a value the page does not allow closes 4400, is not stored, and the other editor goes on", async () => {
      const { owner, asset, A } = await seededDeck(target());
      const editor = await sharedWith(target(), owner, asset.id, "editor");
      const B = await join(target(), editor, asset.id);
      // A turn is under one whole turn.
      B.socket.update(B.generation, editOf(B.doc, () => elementOf(B.doc, "s1", "title").set("rot", 21_600_000)));
      await B.socket.expectClose(4400);

      await send(A, typeTitle(A.doc, "Kept"));
      expect(A.socket.history.filter((frame) => frame.tag === TAG.UPDATE)).toEqual([]);
      const after = await stored(target(), owner, asset.id);
      expect(elementOf(after, "s1", "title").has("rot")).toBe(false);
      expect(titleOf(after).toString()).toBe("<paragraph>Kept</paragraph>");
      A.socket.close();
    });

    test("an empty deck takes no other first content than the seed", async () => {
      const { owner, asset } = await ownedDoc(target(), "slide");
      const A = await join(target(), owner, asset.id);
      A.socket.update(A.generation, editOf(A.doc, () => A.doc.getMap("settings").set("size", [9_144_000, 6_858_000])));
      await A.socket.expectClose(4400);
      const after = await stored(target(), owner, asset.id);
      expect([after.getMap("settings").size, pagesOf(after).size]).toEqual([0, 0]);
    });

    test("removing a page or an object from its map closes 4400 and the object is still there", async () => {
      const { owner, asset, A } = await seededDeck(target());
      for (const remove of [(doc: Y.Doc) => pagesOf(doc).delete("s1"), (doc: Y.Doc) => elementsOf(doc, "s1").delete("title")]) {
        const B = await join(target(), owner, asset.id);
        B.socket.update(B.generation, editOf(B.doc, () => remove(B.doc)));
        await B.socket.expectClose(4400);
      }
      const after = await stored(target(), owner, asset.id);
      expect(slidesOf(after)).toEqual(["s1"]);
      expect(elementsOf(after, "s1").has("title")).toBe(true);
      A.socket.close();
    });

    test("a picture registered on this deck is accepted, one registered on another deck closes 4400", async () => {
      const { owner, asset, A } = await seededDeck(target());
      const blobId = await addPicture(target(), owner, asset.id, A);

      const elsewhere = await createAsset(target(), owner, "slide", "Other deck");
      const foreign = await docImage(target(), owner, elsewhere.id);
      await registered(target(), owner, elsewhere.id, foreign);
      A.socket.update(A.generation, imageEntry(A.doc, "picture002", foreign));
      await A.socket.expectClose(4400);

      const after = await stored(target(), owner, asset.id);
      expect([...after.getMap("images").keys()]).toEqual(["picture001"]);
      expect((after.getMap("images").get("picture001") as unknown[])[0]).toBe(`/v1/blobs/${blobId}`);
    });

    test("a picture of another organization closes 4400 and is not stored", async () => {
      const { owner, asset, A } = await seededDeck(target());
      const other = await ownedDoc(target(), "slide");
      const foreign = await docImage(target(), other.owner, other.asset.id);
      await registered(target(), other.owner, other.asset.id, foreign);
      A.socket.update(A.generation, imageEntry(A.doc, "picture001", foreign));
      await A.socket.expectClose(4400);
      expect([...(await stored(target(), owner, asset.id)).getMap("images").keys()]).toEqual([]);
    });

    test("restore gives the old slides, closes open sockets and takes new edits, and the old picture downloads", async () => {
      const { owner, asset, A } = await seededDeck(target());
      const blobId = await addPicture(target(), owner, asset.id, A);
      await send(A, typeTitle(A.doc, "January"));
      const first = await nameLive(target(), owner, asset.id, "First month");
      await send(A, editOf(A.doc, () => pageOf(A.doc, "s1").set("deleted", true)), ...newSlide(A.doc, "slideLater1", "e"));

      const done = await json<Restored>(await restore(target(), owner, asset.id, first.id), 200);
      expect(done.generation).toBe(2);
      await A.socket.expectClose(4409);
      const old = await stored(target(), owner, asset.id);
      expect(slidesOf(old)).toEqual(["s1"]);
      expect(titleOf(old).toString()).toBe("<paragraph>January</paragraph>");
      expect(elementOf(old, "s1", "element001").get("image")).toBe("picture001");
      expect(await downloadedBytes(target(), owner, asset.id, blobId)).toEqual(png().bytes);

      const again = await join(target(), owner, asset.id);
      await send(again, typeTitle(again.doc, " again"));
      expect(titleOf(await stored(target(), owner, asset.id)).toString()).toBe("<paragraph>January again</paragraph>");
      again.socket.close();
    });

    test("a duplicated deck starts with the slides of its source, both change apart, and the picture downloads", async () => {
      const { owner, asset, A } = await seededDeck(target());
      const blobId = await addPicture(target(), owner, asset.id, A);
      await send(A, typeTitle(A.doc, "Kickoff"));
      const copy = await json<{ id: string }>(await api(target(), "POST", `${ASSETS}/${asset.id}/duplicate`, { cookie: owner.cookie, body: {} }), 201);

      const B = await join(target(), owner, copy.id);
      expect(slidesOf(B.doc)).toEqual(["s1"]);
      expect(titleOf(B.doc).toString()).toBe("<paragraph>Kickoff</paragraph>");
      await send(B, ...newSlide(B.doc, "slideInCopy", "e"));
      await send(A, typeTitle(A.doc, " notes"));

      const [source, duplicate] = [await stored(target(), owner, asset.id), await stored(target(), owner, copy.id)];
      expect(slidesOf(source)).toEqual(["s1"]);
      expect(titleOf(source).toString()).toBe("<paragraph>Kickoff notes</paragraph>");
      expect(slidesOf(duplicate)).toEqual(["s1", "slideInCopy"]);
      expect(titleOf(duplicate).toString()).toBe("<paragraph>Kickoff</paragraph>");
      expect(await downloadedBytes(target(), owner, copy.id, blobId)).toEqual(png().bytes);
      A.socket.close();
      B.socket.close();
    });

    test("a person who loses the editor role while the deck is open can no longer write", async () => {
      const { owner, asset, A } = await seededDeck(target());
      const who = await person(target(), "member", owner.orgId);
      const grantId = await grantWithId(target(), owner, asset.id, who, "editor");
      const joined = await join(target(), who, asset.id);
      await send(joined, typeTitle(joined.doc, "Before"));

      await setGrantRole(target(), owner, asset.id, grantId, "viewer");
      await joined.socket.expectClose(4403, 3000);

      const rejoined = await join(target(), who, asset.id);
      expect(rejoined.sync.role).toBe("viewer");
      rejoined.socket.update(rejoined.generation, typeTitle(rejoined.doc, " and after"));
      await rejoined.socket.expectClose(4403);
      expect(titleOf(await stored(target(), owner, asset.id)).toString()).toBe("<paragraph>Before</paragraph>");
      A.socket.close();
    });
  });
});
