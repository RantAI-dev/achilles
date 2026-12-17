// W4-3 acceptance for document sync between clients: what a joined client receives (SYNC, UPDATE, ACK),
// the role byte and the write rule by role, the generation checks, awareness (presence), and the state
// after every member has left. Numbers in the test names are the brief's behaviours. Written by the test
// worker before the build; do not edit to make them pass. A negative test ("B gets no UPDATE") first
// waits for a later event B must receive, then checks that no UPDATE came before it.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import { WEB_ORIGIN } from "./fixtures.ts";
import { describeContract } from "./harness.ts";
import {
  appendParagraph,
  checkpointCount,
  CRDT,
  decodeAck,
  decodeUpdateFrame,
  DocSocket,
  docOfState,
  docTicket,
  editOf,
  eventually,
  expectOnlyMissing,
  FIXTURE_DISPLAY_NAME,
  fetchState,
  join,
  nextAwareness,
  ownedDoc,
  sameState,
  sharedWith,
  TAG,
  xmlOf,
} from "./crdt-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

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
});
