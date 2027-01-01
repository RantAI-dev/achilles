// The document socket after SYNC: updates, refusals, presence and comment hints, on the server, the
// demo and the client's fake room. The item numbers are those of the plan the doors were built from.
import { expect, setDefaultTimeout, test } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import { readyBlob } from "./chat-fixtures.ts";
import {
  appendElement,
  appendParagraph,
  concat,
  decodeAck,
  decodeUpdateFrame,
  docOfState,
  editOf,
  encodeVaruint,
  fromUtf8,
  helloFrame,
  nextAwareness,
  ONE_MIB,
  ROLE_NAMES,
  ROOT,
  TAG,
  utf8,
  xmlOf,
} from "./crdt-fixtures.ts";
import {
  apiPerson,
  COMMENTS,
  EMPTY_UPDATE,
  enter,
  forEveryDoor,
  type Joined,
  plainClose,
  refused,
  type SyncDoc,
  type SyncDoor,
  tags,
  write,
} from "./doc-sync-doors.ts";
import { person } from "./org-fixtures.ts";

setDefaultTimeout(30_000);

/** A Yjs struct that stands for clocks it does not carry. */
const SKIP_INFO = 10;

const joinAs = async (door: SyncDoor, doc: SyncDoc, role: (typeof ROLE_NAMES)[number]) =>
  enter(door, await door.member(doc, role), doc);

const updateOn = async (joined: Joined) => decodeUpdateFrame((await joined.socket.next(TAG.UPDATE)).body);
const storedXml = async (door: SyncDoor, doc: SyncDoc) => xmlOf(docOfState((await door.state(doc)).update));

/** Three paragraphs typed one after another by one client, as three updates. */
function threeEdits(): { doc: Y.Doc; updates: Uint8Array[] } {
  const doc = new Y.Doc();
  const words = ["Venue is booked", "Catering is next", "Invites go out Monday"];
  return { doc, updates: words.map((line) => editOf(doc, () => appendParagraph(doc, line))) };
}

interface Refusal {
  name: string;
  update: () => Uint8Array | Promise<Uint8Array>;
}

const BAD_CONTENT: Refusal[] = [
  { name: "bytes that do not decode", update: () => Uint8Array.of(9, 9, 9) },
  { name: "a clock gap", update: () => threeEdits().updates[1] },
  {
    name: "a Skip over clocks the room lacks, among changes",
    update: () => {
      const [one, , three] = threeEdits().updates;
      return Y.mergeUpdates([one, three]);
    },
  },
  {
    name: "a Skip over clocks the room lacks, and nothing else",
    update: () => concat(Uint8Array.of(1, 1), encodeVaruint(new Y.Doc().clientID), Uint8Array.of(0, SKIP_INFO, 5, 0)),
  },
  {
    name: "a deletion of clocks the room lacks",
    update: () => {
      const { doc } = threeEdits();
      return editOf(doc, () => doc.getXmlFragment(ROOT).delete(0, 1));
    },
  },
];

const made = (change: (doc: Y.Doc) => void): Uint8Array => {
  const doc = new Y.Doc();
  return editOf(doc, () => change(doc));
};

forEveryDoor(({ door: open, target, unless }) => {
  /** Refused 4400; nothing is stored or passed on, and the others work on. */
  async function expectRefusedContent(door: SyncDoor, doc: SyncDoc, cases: Refusal[]): Promise<void> {
    const witness = await enter(door, doc.owner, doc);
    const observer = await joinAs(door, doc, "viewer");
    for (const { name, update } of cases) {
      const writer = await joinAs(door, doc, "editor");
      writer.socket.update(writer.generation, await update());
      await refused(writer.socket, 4400, "invalid_request");
      expect([name, tags(writer.socket)]).toEqual([name, [TAG.SYNC, TAG.ERROR]]);
    }
    const after = await write(witness, "Minutes are filed");
    expect((await updateOn(observer)).update).toEqual(after.update);
    expect(tags(observer.socket)).toEqual([TAG.SYNC, TAG.UPDATE]);
    const paragraphs = docOfState((await door.state(doc)).update);
    expect(xmlOf(paragraphs)).toBe("<paragraph>Minutes are filed</paragraph>");
    expect(xmlOf(paragraphs, "stray")).toBe("");
  }

  // Item 16.
  test("an editor's change is stored, acknowledged to the sender and passed to everyone else", async () => {
    const door = open();
    const doc = await door.doc();
    const writer = await enter(door, doc.owner, doc);
    const editor = await joinAs(door, doc, "editor");
    const viewer = await joinAs(door, doc, "viewer");
    const update = editOf(writer.doc, () => appendParagraph(writer.doc, "Budget is approved"));
    writer.socket.update(writer.generation, update);
    expect(decodeAck((await writer.socket.next(TAG.ACK)).body).generation).toBe(writer.generation);
    for (const other of [editor, viewer]) {
      const relayed = await updateOn(other);
      expect(relayed.generation).toBe(writer.generation);
      expect(relayed.update).toEqual(update);
    }
    expect(await storedXml(door, doc)).toContain("Budget is approved");
    Y.applyUpdate(editor.doc, update);
    const answer = await write(editor, "Send it to finance");
    expect((await updateOn(writer)).update).toEqual(answer.update);
    // The sender's only UPDATE is the other editor's: its own never came back.
    expect(tags(writer.socket)).toEqual([TAG.SYNC, TAG.ACK, TAG.UPDATE]);
  });

  // Item 17.
  test("changes sent all at once are acknowledged in order and passed on in order", async () => {
    const door = open();
    const doc = await door.doc();
    const writer = await enter(door, doc.owner, doc);
    const peer = await joinAs(door, doc, "editor");
    const lines = ["Kickoff", "Research", "Design", "Build", "Launch"];
    const updates = lines.map((line) => editOf(writer.doc, () => appendParagraph(writer.doc, line)));
    for (const update of updates) writer.socket.update(writer.generation, update);
    const seqs: number[] = [];
    for (const update of updates) {
      seqs.push(decodeAck((await writer.socket.next(TAG.ACK)).body).seq);
      expect((await updateOn(peer)).update).toEqual(update);
    }
    expect(seqs).toEqual([...new Set(seqs)].sort((a, b) => a - b));
  });

  // Item 18.
  test("a change sent again after a lost ACK is acknowledged and not passed on", async () => {
    const door = open();
    const doc = await door.doc();
    const writer = await enter(door, doc.owner, doc);
    const peer = await joinAs(door, doc, "editor");
    const first = await write(writer, "Quarterly review");
    writer.socket.update(writer.generation, first.update);
    expect(decodeAck((await writer.socket.next(TAG.ACK)).body).seq).toBe(first.seq);
    const second = await write(writer, "Bring the numbers");
    expect((await updateOn(peer)).update).toEqual(first.update);
    expect((await updateOn(peer)).update).toEqual(second.update);
    expect(tags(peer.socket)).toEqual([TAG.SYNC, TAG.UPDATE, TAG.UPDATE]);
  });

  test("an empty update is acknowledged for every role and passed on to nobody", async () => {
    const door = open();
    const doc = await door.doc();
    const writer = await enter(door, doc.owner, doc);
    const peer = await joinAs(door, doc, "viewer");
    for (const role of ROLE_NAMES) {
      const member = await joinAs(door, doc, role);
      member.socket.update(member.generation, EMPTY_UPDATE);
      expect(decodeAck((await member.socket.next(TAG.ACK)).body)).toEqual({ generation: member.generation, seq: 0 });
      expect([role, tags(member.socket)]).toEqual([role, [TAG.SYNC, TAG.ACK]]);
    }
    const after = await write(writer, "Lunch is at noon");
    // The first real change of the document: an empty one takes no number.
    expect(after.seq).toBe(1);
    expect((await updateOn(peer)).update).toEqual(after.update);
    expect(tags(peer.socket)).toEqual([TAG.SYNC, TAG.UPDATE]);
  });

  // Item 19.
  test("the role is checked first, then the generation, then the content", async () => {
    const door = open();
    const doc = await door.doc();
    // Bytes that do not decode, and no bytes at all, are judged in the same order.
    for (const content of [Uint8Array.of(9, 9, 9), new Uint8Array(0)]) {
      for (const role of ["viewer", "commenter"] as const) {
        const member = await joinAs(door, doc, role);
        member.socket.update(member.generation + 1, content);
        await refused(member.socket, 4403, "permission_denied");
      }
      const late = await joinAs(door, doc, "editor");
      late.socket.update(late.generation + 1, content);
      await refused(late.socket, 4409, "conflict");
      const careless = await joinAs(door, doc, "editor");
      careless.socket.update(careless.generation, content);
      await refused(careless.socket, 4400, "invalid_request");
    }
  });

  test("a viewer who sends a change the room already holds is still refused as not permitted", async () => {
    const door = open();
    const doc = await door.doc();
    const writer = await enter(door, doc.owner, doc);
    const { update } = await write(writer, "Signed by both sides");
    const viewer = await joinAs(door, doc, "viewer");
    viewer.socket.update(viewer.generation, update);
    await refused(viewer.socket, 4403, "permission_denied");
  });

  // Item 20.
  test("a change that does not decode or leaves clocks out is refused and nothing of it is kept", async () => {
    const door = open();
    await expectRefusedContent(door, await door.doc(), BAD_CONTENT);
  });

  unless("schema", () => {
    test("a change outside the document schema is refused and nothing of it is kept", async () => {
      const door = open();
      await expectRefusedContent(door, await door.doc(), [
        { name: "a root other than default", update: () => made((doc) => appendParagraph(doc, "Hidden notes", "stray")) },
        { name: "an element the schema lacks", update: () => made((doc) => appendElement(doc, "marquee")) },
        { name: "an attribute the schema lacks", update: () => made((doc) => appendElement(doc, "paragraph", { onclick: "alert()" })) },
        { name: "a map key on the root", update: () => made((doc) => doc.getMap(ROOT).set("title", "Quarterly plan")) },
        { name: "an empty text at the top", update: () => made((doc) => doc.getXmlFragment(ROOT).insert(0, [new Y.XmlText()])) },
      ]);
    });
  });

  unless("blobs", () => {
    test("an image that points at another organization's blob is refused", async () => {
      const door = open();
      const doc = await door.doc();
      const stranger = await person(target(), "owner");
      const blob = await readyBlob(target(), stranger);
      await expectRefusedContent(door, doc, [
        { name: "a foreign blob", update: () => made((y) => appendElement(y, "image", { src: `/v1/blobs/${blob.id}` })) },
      ]);
      expect(apiPerson(doc.owner).orgId).not.toBe(stranger.orgId);
    });

    test("an image that points at a blob of the document's organization is taken", async () => {
      const door = open();
      const doc = await door.doc();
      const blob = await readyBlob(target(), apiPerson(doc.owner));
      const writer = await enter(door, doc.owner, doc);
      const src = `/v1/blobs/${blob.id}`;
      writer.socket.update(writer.generation, editOf(writer.doc, () => appendElement(writer.doc, "image", { src })));
      await writer.socket.next(TAG.ACK);
      expect(await storedXml(door, doc)).toContain(src);
    });
  });

  unless("clientIds", () => {
    test("a client id belongs to the person who first wrote with it", async () => {
      const door = open();
      const doc = await door.doc();
      const first = await enter(door, doc.owner, doc);
      await write(first, "Agenda is drafted");
      const second = await joinAs(door, doc, "editor");
      second.doc.clientID = first.doc.clientID;
      second.socket.update(second.generation, editOf(second.doc, () => appendParagraph(second.doc, "Under another id")));
      await refused(second.socket, 4400, "invalid_request");
      await write(first, "Minutes are filed");
      expect(await storedXml(door, doc)).toBe("<paragraph>Agenda is drafted</paragraph><paragraph>Minutes are filed</paragraph>");
      expect(tags(first.socket)).toEqual([TAG.SYNC, TAG.ACK, TAG.ACK]);
    });
  });

  test("a Skip over clocks the room holds is taken", async () => {
    const door = open();
    const doc = await door.doc();
    const writer = await enter(door, doc.owner, doc);
    const [one, two, three] = threeEdits().updates;
    for (const update of [one, two]) {
      writer.socket.update(writer.generation, update);
      await writer.socket.next(TAG.ACK);
    }
    writer.socket.update(writer.generation, Y.mergeUpdates([one, three]));
    await writer.socket.next(TAG.ACK);
    expect(await storedXml(door, doc)).toContain("Invites go out Monday");
  });

  // Item 21.
  test("a frame the protocol has no place for is refused as an invalid request", async () => {
    const door = open();
    const doc = await door.doc();
    const awareness = (payload: string) => concat(Uint8Array.of(TAG.AWARENESS), utf8(payload));
    const note = (bytes: number) => JSON.stringify({ note: "a".repeat(bytes - JSON.stringify({ note: "" }).length) });
    const frames: [string, Uint8Array<ArrayBuffer> | string][] = [
      ["text", JSON.stringify({ type: "ping" })],
      ["a tag nobody knows", Uint8Array.of(0x63)],
      ["a second HELLO", helloFrame(1, Y.encodeStateVector(new Y.Doc()))],
      ["an AWARENESS of 4097 bytes", awareness(note(4097))],
      ["an AWARENESS that is a list", awareness("[1,2]")],
      ["an AWARENESS that is a number", awareness("7")],
      ["an AWARENESS that is no JSON", awareness("{cursor:")],
      ["a message of exactly 1 MiB", awareness(note(ONE_MIB - 1))],
    ];
    for (const [name, frame] of frames) {
      const writer = await joinAs(door, doc, "editor");
      writer.socket.send(frame);
      await refused(writer.socket, 4400, "invalid_request");
      expect([name, tags(writer.socket)]).toEqual([name, [TAG.SYNC, TAG.ERROR]]);
    }
    const peer = await enter(door, doc.owner, doc);
    const writer = await joinAs(door, doc, "editor");
    writer.socket.send(awareness(note(4096)));
    expect((await nextAwareness(peer.socket)).state).toEqual(JSON.parse(note(4096)));
  });

  // Item 22.
  test("a binary message over 1 MiB is closed 1009 with no ERROR frame", async () => {
    const door = open();
    const doc = await door.doc();
    const tooBig = concat(Uint8Array.of(TAG.UPDATE, 1), new Uint8Array(ONE_MIB - 1));
    expect(tooBig.length).toBe(ONE_MIB + 1);
    const writer = await enter(door, doc.owner, doc);
    writer.socket.send(tooBig);
    await plainClose(writer.socket, 1009);
    const early = await door.open(doc);
    early.auth(await door.ticket(doc.owner, doc));
    early.send(tooBig);
    await plainClose(early, 1009);
  });

  // Item 23.
  test("presence reaches the others under the sender's session identity, and an empty one clears it", async () => {
    const door = open();
    const doc = await door.doc();
    const peer = await enter(door, doc.owner, doc);
    const commenter = await door.member(doc, "commenter");
    const sender = await enter(door, commenter, doc);
    const claims = { userId: "someone-else", displayName: "The CEO", role: "editor", cursor: 3 };
    sender.socket.awareness(claims);
    const seen = await nextAwareness(peer.socket);
    expect(seen).toMatchObject({ userId: commenter.userId, displayName: commenter.name, role: "commenter", state: claims });
    expect(seen.connId).toBeDefined();
    sender.socket.awareness(null);
    const cleared = await nextAwareness(peer.socket);
    expect(cleared).toMatchObject({ connId: seen.connId, userId: commenter.userId, state: null });
    peer.socket.awareness({ cursor: 9 });
    // The first presence the sender ever receives is the other member's, so its own never came back.
    expect((await nextAwareness(sender.socket)).userId).toBe(doc.owner.userId);
    expect(tags(sender.socket)).toEqual([TAG.SYNC, TAG.AWARENESS]);
  });

  // Item 24.
  test("a member who had a presence is announced as gone, and one who never had is not", async () => {
    const door = open();
    const doc = await door.doc();
    const peer = await enter(door, doc.owner, doc);
    const present = await joinAs(door, doc, "editor");
    present.socket.awareness({ cursor: "title" });
    const seen = await nextAwareness(peer.socket);
    present.socket.close();
    expect(await nextAwareness(peer.socket)).toMatchObject({ connId: seen.connId, state: null });

    const quiet = await joinAs(door, doc, "viewer");
    quiet.socket.close();
    await quiet.socket.closedWithin();
    const brief = await door.member(doc, "editor");
    const cleared = await enter(door, brief, doc);
    cleared.socket.awareness({ cursor: "body" });
    const next = await nextAwareness(peer.socket);
    expect(next.userId).toBe(brief.userId);
    cleared.socket.awareness(null);
    expect((await nextAwareness(peer.socket)).state).toBeNull();
    // It has no state now, but it had one: its leaving is announced.
    cleared.socket.close();
    expect(await nextAwareness(peer.socket)).toMatchObject({ connId: next.connId, state: null });
  });

  // Item 25.
  test("a changed comment thread is announced to commenters and editors, never to a viewer", async () => {
    const door = open();
    const doc = await door.doc();
    const writer = await enter(door, doc.owner, doc);
    const hearing = [await joinAs(door, doc, "commenter"), await joinAs(door, doc, "editor")];
    const viewer = await joinAs(door, doc, "viewer");
    const expectHint = async (threadId: string, change: string) => {
      for (const member of hearing) {
        const frame = await member.socket.next(COMMENTS);
        expect(JSON.parse(fromUtf8(frame.body))).toEqual({ threadId, change });
      }
    };
    const thread = await door.thread(doc);
    await expectHint(thread.id, "created");
    await thread.resolve();
    await expectHint(thread.id, "updated");
    await thread.remove();
    await expectHint(thread.id, "deleted");
    await write(writer, "Comments are cleared");
    await viewer.socket.next(TAG.UPDATE);
    expect(tags(viewer.socket)).toEqual([TAG.SYNC, TAG.UPDATE]);
  });
});
