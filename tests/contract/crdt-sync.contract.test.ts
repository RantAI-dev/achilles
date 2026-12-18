// W4-3 acceptance for document sync between clients: what a joined client receives (SYNC, UPDATE, ACK),
// the role byte and the write rule by role, the generation checks, awareness (presence), the state after
// every member has left, and what the server refuses (validation and the frame rules). Numbers in the
// test names are the brief's behaviours. Written by the test worker before the build; do not edit to make
// them pass. A negative test ("B gets no UPDATE") first waits for a later event B must receive, then checks
// that no UPDATE came before it.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import { readyBlob } from "./chat-fixtures.ts";
import { WEB_ORIGIN } from "./fixtures.ts";
import { type ContractTarget, describeContract } from "./harness.ts";
import { type Person, person } from "./org-fixtures.ts";
import {
  appendElement,
  appendParagraph,
  checkpointCount,
  CRDT,
  decodeAck,
  decodeUpdateFrame,
  docOfState,
  DocSocket,
  docTicket,
  editOf,
  eventually,
  expectOnlyMissing,
  fetchState,
  FIXTURE_DISPLAY_NAME,
  join,
  nextAwareness,
  ONE_MIB,
  ownedDoc,
  ROOT,
  sameState,
  sharedWith,
  TAG,
  type Joined,
  xmlOf,
} from "./crdt-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

interface Room {
  owner: Person;
  assetId: string;
  /** The member whose update the server refuses. */
  bad: Joined;
  /** The other member, who must keep working and must never hear the refused update. */
  other: Joined;
}

/** A fresh document with two editors joined, both from an empty state. */
async function room(t: ContractTarget): Promise<Room> {
  const { owner, asset } = await ownedDoc(t);
  const badWho = await sharedWith(t, owner, asset.id, "editor");
  const otherWho = await sharedWith(t, owner, asset.id, "editor");
  return { owner, assetId: asset.id, bad: await join(t, badWho, asset.id), other: await join(t, otherWho, asset.id) };
}

/**
 * The refused update closes its sender with 4400. The other member then writes, and its own ACK is the
 * later event it must receive: nothing of the refused update may have come to it before that ACK, and
 * the stored state holds only the other member's paragraph.
 */
async function expectRefused(t: ContractTarget, r: Room, refused: Uint8Array): Promise<void> {
  r.bad.socket.update(r.bad.generation, refused);
  await r.bad.socket.expectClose(4400);

  const later = editOf(r.other.doc, () => appendParagraph(r.other.doc, "after the refusal"));
  r.other.socket.update(r.other.generation, later);
  await r.other.socket.next(TAG.ACK);
  expect(r.other.socket.history.filter((frame) => frame.tag === TAG.UPDATE)).toEqual([]);

  const stored = docOfState((await fetchState(t, r.owner, r.assetId)).update);
  expect(xmlOf(stored)).toBe("<paragraph>after the refusal</paragraph>");
  expect(xmlOf(stored, "other")).toBe("");
}

/** The v1 update struct info byte for a Skip. */
const SKIP_INFO = 10;

/** A lib0 variable-length unsigned integer, as the v1 update encoding writes a client id. */
function varUint(value: number): number[] {
  const bytes: number[] = [];
  while (value > 0x7f) {
    bytes.push((value & 0x7f) | 0x80);
    value = Math.floor(value / 128);
  }
  bytes.push(value);
  return bytes;
}

describeContract("crdt-sync", (target) => {
  describe("sync", () => {
    test("5: A's paragraph is ACKed, and B who joins after gets it in SYNC with the server state vector", async () => {
      const { owner, asset } = await ownedDoc(target());
      const a = await sharedWith(target(), owner, asset.id, "editor");
      const b = await sharedWith(target(), owner, asset.id, "editor");
      const A = await join(target(), a, asset.id);
      A.socket.update(A.generation, editOf(A.doc, () => appendParagraph(A.doc, "Hello from A")));
      const ack = decodeAck((await A.socket.next(TAG.ACK)).body);
      expect(ack.generation).toBe(A.generation);
      expect(Number.isInteger(ack.seq)).toBe(true);

      const B = await join(target(), b, asset.id);
      expect(B.sync.role).toBe("editor");
      expect(xmlOf(B.doc)).toBe("<paragraph>Hello from A</paragraph>");
      expect(Y.decodeStateVector(B.sync.stateVector)).toEqual(Y.decodeStateVector(Y.encodeStateVector(A.doc)));
      A.socket.close();
      B.socket.close();
    });

    test("5: an edit of B reaches A as UPDATE, and GET state equals both documents", async () => {
      const { owner, asset } = await ownedDoc(target());
      const a = await sharedWith(target(), owner, asset.id, "editor");
      const b = await sharedWith(target(), owner, asset.id, "editor");
      const A = await join(target(), a, asset.id);
      A.socket.update(A.generation, editOf(A.doc, () => appendParagraph(A.doc, "Hello from A")));
      await A.socket.next(TAG.ACK);
      const B = await join(target(), b, asset.id);

      B.socket.update(B.generation, editOf(B.doc, () => appendParagraph(B.doc, "Hello from B")));
      await B.socket.next(TAG.ACK);
      const relayed = decodeUpdateFrame((await A.socket.next(TAG.UPDATE)).body);
      expect(relayed.generation).toBe(A.generation);
      Y.applyUpdate(A.doc, relayed.update);
      expect(xmlOf(A.doc)).toBe("<paragraph>Hello from A</paragraph><paragraph>Hello from B</paragraph>");

      const state = await fetchState(target(), a, asset.id);
      const stored = docOfState(state.update);
      expect(sameState(stored, A.doc)).toBe(true);
      expect(sameState(stored, B.doc)).toBe(true);
      A.socket.close();
      B.socket.close();
    });

    test("5: two concurrent edits from A and B converge", async () => {
      const { owner, asset } = await ownedDoc(target());
      const a = await sharedWith(target(), owner, asset.id, "editor");
      const b = await sharedWith(target(), owner, asset.id, "editor");
      const A = await join(target(), a, asset.id);
      const B = await join(target(), b, asset.id);

      // Both edits are made before either client sees the other's, so they are concurrent.
      const fromA = editOf(A.doc, () => appendParagraph(A.doc, "from A"));
      const fromB = editOf(B.doc, () => appendParagraph(B.doc, "from B"));
      A.socket.update(A.generation, fromA);
      B.socket.update(B.generation, fromB);
      await A.socket.next(TAG.ACK);
      await B.socket.next(TAG.ACK);
      Y.applyUpdate(A.doc, decodeUpdateFrame((await A.socket.next(TAG.UPDATE)).body).update);
      Y.applyUpdate(B.doc, decodeUpdateFrame((await B.socket.next(TAG.UPDATE)).body).update);

      expect(sameState(A.doc, B.doc)).toBe(true);
      expect(xmlOf(A.doc)).toContain("from A");
      expect(xmlOf(A.doc)).toContain("from B");
      const state = await fetchState(target(), a, asset.id);
      expect(sameState(docOfState(state.update), A.doc)).toBe(true);
      A.socket.close();
      B.socket.close();
    });

    test("5: a client that was offline rejoins with its own state vector and gets only what it lacks", async () => {
      const { owner, asset } = await ownedDoc(target());
      const a = await sharedWith(target(), owner, asset.id, "editor");
      const b = await sharedWith(target(), owner, asset.id, "editor");
      const A = await join(target(), a, asset.id);
      A.socket.update(A.generation, editOf(A.doc, () => appendParagraph(A.doc, "first")));
      await A.socket.next(TAG.ACK);
      const B = await join(target(), b, asset.id);
      const offlineSv = Y.encodeStateVector(B.doc);
      B.socket.close();
      await B.socket.closedWithin();

      A.socket.update(A.generation, editOf(A.doc, () => appendParagraph(A.doc, "second")));
      await A.socket.next(TAG.ACK);
      const back = await join(target(), b, asset.id, B.doc);
      expectOnlyMissing(back.sync.diff, offlineSv);
      expect(xmlOf(back.doc)).toBe("<paragraph>first</paragraph><paragraph>second</paragraph>");
      A.socket.close();
      back.socket.close();
    });

    test("5: the sender does not get its own update back", async () => {
      const { owner, asset } = await ownedDoc(target());
      const a = await sharedWith(target(), owner, asset.id, "editor");
      const b = await sharedWith(target(), owner, asset.id, "editor");
      const A = await join(target(), a, asset.id);
      A.socket.update(A.generation, editOf(A.doc, () => appendParagraph(A.doc, "from A")));
      await A.socket.next(TAG.ACK);
      const B = await join(target(), b, asset.id);
      B.socket.update(B.generation, editOf(B.doc, () => appendParagraph(B.doc, "from B")));

      // B's update is the later event A must receive. Its content shows it is B's, not an echo of A's.
      const relayed = decodeUpdateFrame((await A.socket.next(TAG.UPDATE)).body);
      Y.applyUpdate(A.doc, relayed.update);
      expect(xmlOf(A.doc)).toBe("<paragraph>from A</paragraph><paragraph>from B</paragraph>");
      expect(A.socket.history.filter((frame) => frame.tag === TAG.UPDATE)).toHaveLength(1);
      A.socket.close();
      B.socket.close();
    });
    test("5: a merged update whose Skip covers clocks the server holds is applied and relayed", async () => {
      const { owner, asset } = await ownedDoc(target());
      const a = await sharedWith(target(), owner, asset.id, "editor");
      const b = await sharedWith(target(), owner, asset.id, "editor");
      const A = await join(target(), a, asset.id);
      const B = await join(target(), b, asset.id);
      const u1 = editOf(A.doc, () => appendParagraph(A.doc, "one"));
      A.socket.update(A.generation, u1);
      await A.socket.next(TAG.ACK);
      A.socket.update(A.generation, editOf(A.doc, () => appendParagraph(A.doc, "two")));
      await A.socket.next(TAG.ACK);
      const u3 = editOf(A.doc, () => appendParagraph(A.doc, "three"));
      // Yjs merges 1 and 3 into one update that steps over the clocks of 2 with a Skip.
      const merged = Y.mergeUpdates([u1, u3]);
      expect(Y.decodeUpdate(merged).structs.some((struct) => struct instanceof Y.Skip)).toBe(true);

      A.socket.update(A.generation, merged);
      await A.socket.next(TAG.ACK);
      for (let relayed = 0; relayed < 3; relayed++) {
        Y.applyUpdate(B.doc, decodeUpdateFrame((await B.socket.next(TAG.UPDATE)).body).update);
      }
      expect(xmlOf(B.doc)).toBe("<paragraph>one</paragraph><paragraph>two</paragraph><paragraph>three</paragraph>");
      expect(sameState(docOfState((await fetchState(target(), a, asset.id)).update), A.doc)).toBe(true);
      // B's own write is the later event: once it is ACKed, any fourth relay of the merge would be here.
      B.socket.update(B.generation, editOf(B.doc, () => appendParagraph(B.doc, "from B")));
      await B.socket.next(TAG.ACK);
      expect(B.socket.history.filter((frame) => frame.tag === TAG.UPDATE)).toHaveLength(3);
      A.socket.close();
      B.socket.close();
    });
  });

  describe("roles and generations", () => {
    test("5: the SYNC role byte says viewer, commenter or editor", async () => {
      const { owner, asset } = await ownedDoc(target());
      for (const role of ["viewer", "commenter", "editor"] as const) {
        const who = await sharedWith(target(), owner, asset.id, role);
        const joined = await join(target(), who, asset.id);
        expect(joined.sync.role).toBe(role);
        joined.socket.close();
      }
    });

    for (const role of ["viewer", "commenter"] as const) {
      test(`7: a ${role}'s UPDATE closes 4403, is absent from GET state, and the editor beside it gets no UPDATE`, async () => {
        const { owner, asset } = await ownedDoc(target());
        const writer = await sharedWith(target(), owner, asset.id, role);
        const editor = await sharedWith(target(), owner, asset.id, "editor");
        const W = await join(target(), writer, asset.id);
        const E = await join(target(), editor, asset.id);

        W.socket.update(W.generation, editOf(W.doc, () => appendParagraph(W.doc, `${role} text`)));
        await W.socket.expectClose(4403);

        // The editor's own write is the later event: it is ACKed, and the refused update was never relayed.
        E.socket.update(E.generation, editOf(E.doc, () => appendParagraph(E.doc, "editor text")));
        await E.socket.next(TAG.ACK);
        expect(E.socket.history.filter((frame) => frame.tag === TAG.UPDATE)).toEqual([]);
        const state = await fetchState(target(), editor, asset.id);
        expect(xmlOf(docOfState(state.update))).toBe("<paragraph>editor text</paragraph>");
        E.socket.close();
      });
    }

    test("5: a HELLO with generation 999 closes 4409", async () => {
      const { owner, asset } = await ownedDoc(target());
      const editor = await sharedWith(target(), owner, asset.id, "editor");
      const { generation } = await fetchState(target(), editor, asset.id);
      expect(generation).not.toBe(999);
      const socket = new DocSocket(`${CRDT}/${asset.id}/ws`, WEB_ORIGIN, target().openSocket);
      await socket.opened;
      socket.auth(await docTicket(target(), editor, asset.id));
      socket.hello(999, Y.encodeStateVector(new Y.Doc()));
      await socket.expectClose(4409);
    });

    test("7: an UPDATE with generation 999 from an editor closes 4409", async () => {
      const { owner, asset } = await ownedDoc(target());
      const editor = await sharedWith(target(), owner, asset.id, "editor");
      const E = await join(target(), editor, asset.id);
      expect(E.generation).not.toBe(999);
      E.socket.update(999, editOf(E.doc, () => appendParagraph(E.doc, "stale")));
      await E.socket.expectClose(4409);
    });
  });

  describe("presence", () => {
    test("5: B sees A's state with A's real userId and displayName", async () => {
      const { owner, asset } = await ownedDoc(target());
      const a = await sharedWith(target(), owner, asset.id, "editor");
      const b = await sharedWith(target(), owner, asset.id, "editor");
      const A = await join(target(), a, asset.id);
      const B = await join(target(), b, asset.id);
      A.socket.awareness({ cursor: 1 });
      const seen = await nextAwareness(B.socket, (message) => message.userId === a.userId);
      expect(seen.displayName).toBe(FIXTURE_DISPLAY_NAME);
      expect(seen.state).toEqual({ cursor: 1 });
      A.socket.close();
      B.socket.close();
    });

    test("5: a false userId, displayName or role in A's state stays inside its state", async () => {
      const { owner, asset } = await ownedDoc(target());
      const a = await sharedWith(target(), owner, asset.id, "commenter");
      const b = await sharedWith(target(), owner, asset.id, "editor");
      const A = await join(target(), a, asset.id);
      const B = await join(target(), b, asset.id);
      const claimed = Bun.randomUUIDv7();
      A.socket.awareness({ userId: claimed, displayName: "Mallory", role: "editor", cursor: 3 });
      const seen = await nextAwareness(B.socket, (message) => message.state?.cursor === 3);
      expect(seen.userId).toBe(a.userId);
      expect(seen.displayName).toBe(FIXTURE_DISPLAY_NAME);
      expect(seen.role).toBe("commenter");
      expect(seen.state).toEqual({ userId: claimed, displayName: "Mallory", role: "editor", cursor: 3 });
      A.socket.close();
      B.socket.close();
    });

    test("5: a joiner gets A's awareness after SYNC", async () => {
      const { owner, asset } = await ownedDoc(target());
      const a = await sharedWith(target(), owner, asset.id, "editor");
      const b = await sharedWith(target(), owner, asset.id, "editor");
      const A = await join(target(), a, asset.id);
      A.socket.awareness({ cursor: 1 });
      // A's next ACK means the room has taken A's awareness frame, which came first on A's socket.
      A.socket.update(A.generation, editOf(A.doc, () => appendParagraph(A.doc, "marker")));
      await A.socket.next(TAG.ACK);

      const B = await join(target(), b, asset.id);
      expect(B.socket.history[0].tag).toBe(TAG.SYNC);
      const seen = await nextAwareness(B.socket, (message) => message.userId === a.userId);
      expect(seen.state).toEqual({ cursor: 1 });
      A.socket.close();
      B.socket.close();
    });

    test("5: when A leaves, B gets A's state as null with A's userId", async () => {
      const { owner, asset } = await ownedDoc(target());
      const a = await sharedWith(target(), owner, asset.id, "editor");
      const b = await sharedWith(target(), owner, asset.id, "editor");
      const A = await join(target(), a, asset.id);
      const B = await join(target(), b, asset.id);
      A.socket.awareness({ cursor: 1 });
      await nextAwareness(B.socket, (message) => message.state !== null);
      A.socket.close();
      const left = await nextAwareness(B.socket, (message) => message.state === null);
      expect(left.userId).toBe(a.userId);
      B.socket.close();
    });

    test("5: an empty awareness payload clears the state B sees", async () => {
      const { owner, asset } = await ownedDoc(target());
      const a = await sharedWith(target(), owner, asset.id, "editor");
      const b = await sharedWith(target(), owner, asset.id, "editor");
      const A = await join(target(), a, asset.id);
      const B = await join(target(), b, asset.id);
      A.socket.awareness({ cursor: 1 });
      await nextAwareness(B.socket, (message) => message.state !== null);
      A.socket.awareness(null);
      const cleared = await nextAwareness(B.socket, (message) => message.state === null);
      expect(cleared.userId).toBe(a.userId);
      A.socket.close();
      B.socket.close();
    });
  });

  describe("persistence", () => {
    test("9: after both leave, GET state equals the document, a checkpoint exists within 20 s, and a later join gets the same", async () => {
      const { owner, asset } = await ownedDoc(target());
      const a = await sharedWith(target(), owner, asset.id, "editor");
      const b = await sharedWith(target(), owner, asset.id, "editor");
      const c = await sharedWith(target(), owner, asset.id, "viewer");
      const A = await join(target(), a, asset.id);
      A.socket.update(A.generation, editOf(A.doc, () => appendParagraph(A.doc, "kept by A")));
      await A.socket.next(TAG.ACK);
      const B = await join(target(), b, asset.id);
      B.socket.update(B.generation, editOf(B.doc, () => appendParagraph(B.doc, "kept by B")));
      await B.socket.next(TAG.ACK);
      Y.applyUpdate(A.doc, decodeUpdateFrame((await A.socket.next(TAG.UPDATE)).body).update);
      expect(sameState(A.doc, B.doc)).toBe(true);

      A.socket.close();
      B.socket.close();
      await A.socket.closedWithin();
      await B.socket.closedWithin();

      // The room closes after its 5 s grace and checkpoints the asset: the only long wait in these suites.
      await eventually(async () => (await checkpointCount(asset.id)) > 0, 20_000);
      const state = await fetchState(target(), a, asset.id);
      expect(sameState(docOfState(state.update), A.doc)).toBe(true);

      const C = await join(target(), c, asset.id);
      expect(sameState(C.doc, A.doc)).toBe(true);
      expect(xmlOf(C.doc)).toBe("<paragraph>kept by A</paragraph><paragraph>kept by B</paragraph>");
      C.socket.close();
    }, { timeout: 40_000 });
  });

  describe("8: an update that breaks the document rules", () => {
    test("8: an element outside doc-schema.v1.json (script) is refused with 4400 and not broadcast", async () => {
      const r = await room(target());
      const refused = editOf(r.bad.doc, () => appendElement(r.bad.doc, "script"));
      await expectRefused(target(), r, refused);
    });

    test("8: an update with a missing predecessor is refused with 4400 and not broadcast", async () => {
      const r = await room(target());
      // The first paragraph is made but never sent, so the second depends on a predecessor the server lacks.
      const scratch = new Y.Doc();
      editOf(scratch, () => appendParagraph(scratch, "first"));
      const dependent = editOf(scratch, () => appendParagraph(scratch, "second"));
      await expectRefused(target(), r, dependent);
    });

    test("8: a merged update whose Skip covers clocks the server lacks is refused with 4400 and not broadcast", async () => {
      const r = await room(target());
      // Paragraph two is never sent, so the Skip over its clocks leaves a gap the server does not hold.
      // Three goes first in the fragment, so its only origin is clock 0 of one, which the merge carries:
      // the gap under the Skip is the one reason left to refuse it.
      const scratch = new Y.Doc();
      const u1 = editOf(scratch, () => appendParagraph(scratch, "one"));
      editOf(scratch, () => appendParagraph(scratch, "two"));
      const u3 = editOf(scratch, () => {
        const paragraph = new Y.XmlElement("paragraph");
        scratch.getXmlFragment(ROOT).insert(0, [paragraph]);
        const run = new Y.XmlText();
        paragraph.insert(0, [run]);
        run.insert(0, "three");
      });
      const merged = Y.mergeUpdates([u1, u3]);
      expect(Y.decodeUpdate(merged).structs.some((struct) => struct instanceof Y.Skip)).toBe(true);
      await expectRefused(target(), r, merged);
    });

    test("8: an update that is only a Skip over clocks the server lacks is refused with 4400 and not broadcast", async () => {
      const r = await room(target());
      // The room's clock-gap check reads only inserted ranges and a Skip inserts none, so this
      // reaches the place index's Skip check (crates/achilles-crdt/src/places.rs) alone.
      const skipOnly = Uint8Array.from([1, 1, ...varUint(r.bad.doc.clientID), 0, SKIP_INFO, 5, 0]);
      const structs = Y.decodeUpdate(skipOnly).structs;
      expect(structs).toHaveLength(1);
      expect(structs[0]).toBeInstanceOf(Y.Skip);
      await expectRefused(target(), r, skipOnly);
    });

    test("8: an image whose blob belongs to another organization is refused with 4400 and not broadcast", async () => {
      const r = await room(target());
      const foreign = await person(target(), "member");
      const blob = await readyBlob(target(), foreign);
      const refused = editOf(r.bad.doc, () => appendElement(r.bad.doc, "image", { src: `/v1/blobs/${blob.id}` }));
      await expectRefused(target(), r, refused);
    });

    test("8: a write to a root other than default is refused with 4400 and not broadcast", async () => {
      const r = await room(target());
      const refused = editOf(r.bad.doc, () => appendParagraph(r.bad.doc, "stray", "other"));
      await expectRefused(target(), r, refused);
    });

    test("8: an image whose blob belongs to the same organization is accepted and relayed", async () => {
      const r = await room(target());
      const blob = await readyBlob(target(), r.owner);
      const image = editOf(r.bad.doc, () => appendElement(r.bad.doc, "image", { src: `/v1/blobs/${blob.id}` }));
      r.bad.socket.update(r.bad.generation, image);
      await r.bad.socket.next(TAG.ACK);

      const relayed = decodeUpdateFrame((await r.other.socket.next(TAG.UPDATE)).body);
      Y.applyUpdate(r.other.doc, relayed.update);
      expect(xmlOf(r.other.doc)).toBe(`<image src="/v1/blobs/${blob.id}"></image>`);
    });
  });

  describe("5 and 6: the frame rules of an authenticated socket", () => {
    /** One fresh editor, joined to a fresh asset. Its socket is the one a bad frame is sent on. */
    async function joinedEditor() {
      const { owner, asset } = await ownedDoc(target());
      const editor = await sharedWith(target(), owner, asset.id, "editor");
      return join(target(), editor, asset.id);
    }

    test("5: a text frame after auth closes 4400", async () => {
      const joined = await joinedEditor();
      joined.socket.send(JSON.stringify({ type: "ping" }));
      await joined.socket.expectClose(4400);
    });

    test("5: an unknown tag closes 4400", async () => {
      const joined = await joinedEditor();
      joined.socket.send(Uint8Array.of(0x7f, 0x01, 0x02));
      await joined.socket.expectClose(4400);
    });

    test("5: a malformed payload closes 4400: a HELLO whose generation varuint is truncated", async () => {
      const joined = await joinedEditor();
      joined.socket.send(Uint8Array.of(0x01, 0x80));
      await joined.socket.expectClose(4400);
    });

    test("5: a binary frame that passes the length check but is no Yjs update closes 4400", async () => {
      // Exactly the cap is not longer than the cap, so it is decoded, and the bytes do not decode.
      const joined = await joinedEditor();
      const frame = new Uint8Array(ONE_MIB);
      frame[0] = TAG.UPDATE;
      frame[1] = 0x01;
      frame.fill(0xff, 2);
      joined.socket.send(frame);
      await joined.socket.expectClose(4400);
    });

    test("6: a binary message of 1,048,577 bytes closes 1009", async () => {
      const joined = await joinedEditor();
      joined.socket.send(new Uint8Array(ONE_MIB + 1));
      expect((await joined.socket.closedWithin()).code).toBe(1009);
    });
  });
});
