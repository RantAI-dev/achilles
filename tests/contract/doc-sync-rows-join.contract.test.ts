// The document socket up to SYNC (docs/realtime.md, "Document socket"), on the server, the demo and
// the client's fake room. The item numbers are those of the plan the three doors were built from.
import { expect, setDefaultTimeout, test } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import {
  appendParagraph,
  concat,
  decodeAwareness,
  decodeSync,
  decodeUpdateFrame,
  type DocSocket,
  docOfState,
  editOf,
  expectOnlyMissing,
  nextAwareness,
  ROLE_NAMES,
  sameState,
  TAG,
  utf8,
  xmlOf,
} from "./crdt-fixtures.ts";
import {
  authed,
  enter,
  forEveryDoor,
  gatewaySockets,
  plainClose,
  refused,
  signedIn,
  type SyncDoc,
  type SyncDoor,
  tags,
  type Who,
  write,
} from "./doc-sync-doors.ts";

setDefaultTimeout(30_000);

/** Joins as soon as a place is free: a server frees it a moment after the client sees its close. */
async function enterWhenFree(door: SyncDoor, who: Who, doc: SyncDoc): Promise<DocSocket> {
  const until = Date.now() + 2000;
  for (;;) {
    const socket = await authed(door, who, doc);
    socket.hello((await door.state(doc)).generation, Y.encodeStateVector(new Y.Doc()));
    const first = await Promise.race([socket.next(TAG.SYNC).then(() => "joined"), socket.closed.then(() => "refused")]);
    if (first === "joined") return socket;
    if (Date.now() > until) throw new Error("no place was freed within 2 seconds");
    await Bun.sleep(20);
  }
}

forEveryDoor(({ door: open, target, unless }) => {
  // Item 5.
  test("a first frame that is not a good auth message is refused as unauthenticated", async () => {
    const door = open();
    const doc = await door.doc();
    const reader = await door.member(doc, "editor");
    const message = async () => JSON.stringify({ type: "auth", ticket: await door.ticket(reader, doc) });
    const first: [string, () => Promise<Uint8Array<ArrayBuffer> | string>][] = [
      ["the auth message as binary", async () => concat(utf8(await message()))],
      ["text that is no JSON", async () => "let me in"],
      ["no ticket", async () => JSON.stringify({ type: "auth" })],
      ["a ticket nobody issued", async () => JSON.stringify({ type: "auth", ticket: "borrowed-from-a-friend" })],
    ];
    for (const [name, frame] of first) {
      const socket = await door.open(doc);
      socket.send(await frame());
      await refused(socket, 4401, "unauthenticated");
      expect([name, tags(socket)]).toEqual([name, [TAG.ERROR]]);
    }
  });

  test("a first text of another type is refused as unauthenticated, and its ticket still signs in", async () => {
    const door = open();
    const doc = await door.doc();
    const ticket = await door.ticket(doc.owner, doc);
    const other = await door.open(doc);
    other.send(JSON.stringify({ type: "join", ticket }));
    await refused(other, 4401, "unauthenticated");
    expect(tags(other)).toEqual([TAG.ERROR]);
    const again = await door.open(doc);
    again.auth(ticket);
    again.hello((await door.state(doc)).generation, Y.encodeStateVector(new Y.Doc()));
    await again.next(TAG.SYNC);
    expect(tags(again)).toEqual([TAG.SYNC]);
  });

  test("a sign-in text over 4,096 bytes is closed 1009 with no ERROR frame, and one of 4,096 signs in", async () => {
    const door = open();
    const doc = await door.doc();
    const ticket = await door.ticket(doc.owner, doc);
    const frame = (note: string) => JSON.stringify({ type: "auth", ticket, note });
    const sized = (bytes: number) => frame("a".repeat(bytes - frame("").length));
    const long = await door.open(doc);
    long.send(sized(4097));
    await plainClose(long, 1009);
    const full = await door.open(doc);
    full.send(sized(4096));
    full.hello((await door.state(doc)).generation, Y.encodeStateVector(new Y.Doc()));
    await full.next(TAG.SYNC);
    expect(tags(full)).toEqual([TAG.SYNC]);
  });

  // Item 6.
  test("the 33rd document socket of one person is refused right after auth, and a closed one frees its place", async () => {
    const door = open();
    const doc = await door.doc();
    const busy = await door.member(doc, "editor");
    // Sockets of /v1/ws do not count: ten are open while all 32 places are taken.
    const chats = door.kind === "fake" ? [] : await gatewaySockets(target(), busy, 10);
    try {
      const freeOne = await door.fillPlaces(busy, doc);
      const extra = await authed(door, busy, doc);
      await refused(extra, 4429, "rate_limited");
      expect(tags(extra)).toEqual([TAG.ERROR]);
      // The fake refuses by a switch, so it cannot show that the count is per person (placeCount).
      if (door.kind !== "fake") await enter(door, doc.owner, doc);
      await freeOne();
      await enterWhenFree(door, busy, doc);
    } finally {
      for (const chat of chats) chat.close();
    }
  });

  unless("placeCount", () => {
    test("a person's 32 places are counted over all documents, not per document", async () => {
      const door = open();
      const doc = await door.doc();
      const other = await door.another(doc);
      await door.fillPlaces(doc.owner, doc);
      const extra = await authed(door, doc.owner, other);
      await refused(extra, 4429, "rate_limited");
    });
  });

  test("a person whose places are full and who lost the document is refused for the places", async () => {
    const door = open();
    const doc = await door.doc();
    const busy = await door.member(doc, "editor");
    const ticket = await door.ticket(busy, doc);
    // Losing a document closes its sockets, so the places are taken on one of their own. The fake's
    // switch belongs to one room.
    const kept = door.kind === "fake" ? doc : await door.another({ ...doc, owner: busy });
    await door.fillPlaces(busy, kept);
    await door.setRole(busy, doc, null);
    const socket = await door.open(doc);
    socket.auth(ticket);
    await refused(socket, 4429, "rate_limited");
    expect(tags(socket)).toEqual([TAG.ERROR]);
  });

  // Item 7.
  test("a person who lost the document after taking a ticket is refused as not permitted", async () => {
    const door = open();
    const doc = await door.doc();
    const reader = await door.member(doc, "editor");
    const ticket = await door.ticket(reader, doc);
    await door.setRole(reader, doc, null);
    const socket = await door.open(doc);
    socket.auth(ticket);
    await refused(socket, 4403, "permission_denied");
    expect(tags(socket)).toEqual([TAG.ERROR]);
  });

  // Item 8.
  test("anything but a good HELLO after auth is refused as an invalid request", async () => {
    const door = open();
    const doc = await door.doc();
    const frames: [string, Uint8Array<ArrayBuffer> | string][] = [
      ["text", JSON.stringify({ type: "hello" })],
      ["an UPDATE", Uint8Array.of(TAG.UPDATE, 1, 0, 0)],
      ["an AWARENESS", concat(Uint8Array.of(TAG.AWARENESS), utf8("{}"))],
      ["a tag nobody knows", Uint8Array.of(0x63)],
      ["an empty message", new Uint8Array()],
      ["a HELLO cut inside its generation", Uint8Array.of(TAG.HELLO, 0x80)],
      ["a HELLO whose state vector does not decode", Uint8Array.of(TAG.HELLO, 1, 5)],
    ];
    for (const [name, frame] of frames) {
      const writer = await door.member(doc, "editor");
      const socket = await authed(door, writer, doc);
      socket.send(frame);
      await refused(socket, 4400, "invalid_request");
      expect([name, tags(socket)]).toEqual([name, [TAG.ERROR]]);
    }
  });

  // Item 10.
  test("a HELLO of another generation is refused as a conflict", async () => {
    const door = open();
    const doc = await door.doc();
    const socket = await authed(door, doc.owner, doc);
    socket.hello((await door.state(doc)).generation + 1, Y.encodeStateVector(new Y.Doc()));
    await refused(socket, 4409, "conflict");
    expect(tags(socket)).toEqual([TAG.ERROR]);
  });

  // Item 11.
  test("after three refused frames a person is rate limited on that document, after HELLO", async () => {
    const door = open();
    const doc = await door.doc();
    const clumsy = await door.member(doc, "editor");
    await door.strikeOut(clumsy, doc);
    const socket = await authed(door, clumsy, doc);
    // A round trip of its own, so a close that came straight after auth would be here by now.
    await signedIn(door, doc);
    expect(socket.history).toEqual([]);
    expect(socket.ws.readyState).toBe(WebSocket.OPEN);
    socket.hello((await door.state(doc)).generation, Y.encodeStateVector(new Y.Doc()));
    await refused(socket, 4429, "rate_limited");
    expect(tags(socket)).toEqual([TAG.ERROR]);
    // A HELLO that does not decode gets its own answer, so the limit is looked up only once HELLO is read.
    const broken = await authed(door, clumsy, doc);
    broken.send(Uint8Array.of(TAG.HELLO));
    await refused(broken, 4400, "invalid_request");
  });

  test("a person who is rate limited on a document is refused as that also for another generation", async () => {
    const door = open();
    const doc = await door.doc();
    const clumsy = await door.member(doc, "editor");
    await door.strikeOut(clumsy, doc);
    const socket = await authed(door, clumsy, doc);
    socket.hello((await door.state(doc)).generation + 1, Y.encodeStateVector(new Y.Doc()));
    await refused(socket, 4429, "rate_limited");
    expect(tags(socket)).toEqual([TAG.ERROR]);
  });

  unless("strikeCount", () => {
    test("frames refused before SYNC count too, and only for that person on that document", async () => {
      const door = open();
      const doc = await door.doc();
      const other = await door.another(doc);
      const generation = (await door.state(doc)).generation;
      const early = [JSON.stringify({ type: "hello" }), Uint8Array.of(TAG.UPDATE, 1, 0, 0), Uint8Array.of(TAG.HELLO, 0x80)];
      for (const frame of early) {
        const socket = await authed(door, doc.owner, doc);
        socket.send(frame);
        await refused(socket, 4400, "invalid_request");
      }
      const banned = await authed(door, doc.owner, doc);
      banned.hello(generation, Y.encodeStateVector(new Y.Doc()));
      await refused(banned, 4429, "rate_limited");
      (await enter(door, doc.owner, other)).socket.close();
      const colleague = await door.member(doc, "editor");
      (await enter(door, colleague, doc)).socket.close();
    });
  });

  // Item 12.
  for (const role of ROLE_NAMES) {
    test(`SYNC tells a ${role} the generation and role, and sends only what the client lacks`, async () => {
      const door = open();
      const doc = await door.doc();
      const author = await enter(door, doc.owner, doc);
      await write(author, "Agenda for the offsite");
      const reader = await door.member(doc, role);
      const mine = new Y.Doc();
      (await enter(door, reader, doc, mine)).socket.close();
      const have = Y.encodeStateVector(mine);
      await write(author, "Book the room by Friday");
      const back = await enter(door, reader, doc, mine);
      const stored = await door.state(doc);
      expect(back.sync.generation).toBe(stored.generation);
      expect(back.sync.role).toBe(role);
      expect(Y.decodeStateVector(back.sync.stateVector)).toEqual(
        Y.decodeStateVector(Y.encodeStateVector(docOfState(stored.update))),
      );
      expectOnlyMissing(back.sync.diff, have);
      expect(sameState(mine, docOfState(stored.update))).toBe(true);
      expect(tags(back.socket)).toEqual([TAG.SYNC]);
    });
  }

  // Item 13.
  test("after SYNC a joiner gets one AWARENESS frame for each other member that has a state now", async () => {
    const door = open();
    const doc = await door.doc();
    const observer = await enter(door, doc.owner, doc);
    const present = await door.member(doc, "editor");
    const gone = await door.member(doc, "editor");
    const quiet = await door.member(doc, "commenter");
    const first = await enter(door, present, doc);
    first.socket.awareness({ cursor: "title" });
    await nextAwareness(observer.socket, (message) => message.userId === present.userId);
    const second = await enter(door, gone, doc);
    second.socket.awareness({ cursor: "summary" });
    await nextAwareness(observer.socket, (message) => message.userId === gone.userId);
    second.socket.awareness(null);
    await nextAwareness(observer.socket, (message) => message.userId === gone.userId && message.state === null);
    await enter(door, quiet, doc);
    const joiner = await enter(door, await door.member(doc, "viewer"), doc);
    await write(first, "Notes from Monday");
    await joiner.socket.next(TAG.UPDATE);
    expect(tags(joiner.socket)).toEqual([TAG.SYNC, TAG.AWARENESS, TAG.UPDATE]);
    const announced = decodeAwareness(joiner.socket.history[1].body);
    expect(announced).toMatchObject({
      userId: present.userId,
      displayName: present.name,
      role: "editor",
      state: { cursor: "title" },
    });
  });

  // Item 14.
  test("frames sent right after HELLO are handled after SYNC, in the order they were sent", async () => {
    const door = open();
    const doc = await door.doc();
    const peer = await enter(door, doc.owner, doc);
    const eager = await door.member(doc, "editor");
    const ticket = await door.ticket(eager, doc);
    const { generation } = await door.state(doc);
    const release = door.holdSync(doc);
    const socket = await door.open(doc);
    const mine = new Y.Doc();
    const one = editOf(mine, () => appendParagraph(mine, "Hire a second designer"));
    const two = editOf(mine, () => appendParagraph(mine, "Start in February"));
    socket.auth(ticket);
    socket.hello(generation, Y.encodeStateVector(new Y.Doc()));
    socket.update(generation, one);
    socket.update(generation, two);
    socket.awareness({ cursor: "end" });
    await release();
    const sync = decodeSync((await socket.next(TAG.SYNC)).body);
    expect(sync.generation).toBe(generation);
    await socket.next(TAG.ACK);
    await socket.next(TAG.ACK);
    expect(tags(socket)).toEqual([TAG.SYNC, TAG.ACK, TAG.ACK]);
    expect(decodeUpdateFrame((await peer.socket.next(TAG.UPDATE)).body).update).toEqual(one);
    expect(decodeUpdateFrame((await peer.socket.next(TAG.UPDATE)).body).update).toEqual(two);
    expect((await nextAwareness(peer.socket)).state).toEqual({ cursor: "end" });
    expect(xmlOf(docOfState((await door.state(doc)).update))).toContain("Start in February");
  });

  // Which of SYNC and ACK still arrive is open: the server drops what it has queued when it closes.
  test("a refused frame right behind an early change does not undo that change", async () => {
    const door = open();
    const doc = await door.doc();
    const eager = await door.member(doc, "editor");
    const ticket = await door.ticket(eager, doc);
    const { generation } = await door.state(doc);
    const release = door.holdSync(doc);
    const socket = await door.open(doc);
    const mine = new Y.Doc();
    socket.auth(ticket);
    socket.hello(generation, Y.encodeStateVector(new Y.Doc()));
    socket.update(generation, editOf(mine, () => appendParagraph(mine, "Hire a second designer")));
    socket.send("no text frames here");
    await release();
    await refused(socket, 4400, "invalid_request");
    expect(tags(socket).at(-1)).toBe(TAG.ERROR);
    // The document takes frames and joins in order, so whoever joins now comes after the change.
    const { sync } = await enter(door, doc.owner, doc);
    expect(xmlOf(docOfState(sync.diff))).toBe("<paragraph>Hire a second designer</paragraph>");
    // What a join is given has been stored by then.
    expect(await door.state(doc).then(({ update }) => xmlOf(docOfState(update)))).toBe(xmlOf(docOfState(sync.diff)));
  });
});
