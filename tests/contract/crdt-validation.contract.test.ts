// W4-3 acceptance for what the document socket refuses: an update that breaks the document rules (8),
// the frame rules (5 and 6). Numbers in the test names are the brief's behaviours. Written by the test
// worker before the build; do not edit to make them pass. A refused update is never stored or broadcast,
// so the other member's own ACK is the later event it must receive, and nothing may come before it. Each
// negative test uses a fresh asset, so the 4400 strikes of one user on one asset never add up.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import { readyBlob } from "./chat-fixtures.ts";
import { type ContractTarget, describeContract } from "./harness.ts";
import { type Person, person } from "./org-fixtures.ts";
import {
  appendElement,
  appendParagraph,
  decodeUpdateFrame,
  docOfState,
  editOf,
  fetchState,
  join,
  type Joined,
  ONE_MIB,
  ownedDoc,
  sharedWith,
  TAG,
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

describeContract("crdt-validation", (target) => {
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
