// Docs comments, the restore rule: a comment anchor is a pair of Yjs relative positions, and the
// server changes nothing on a restore. An anchor on text the snapshot holds still finds that text in
// the document loaded from the snapshot; an anchor on text written after it finds nothing. Written
// before the build; do not edit to make it pass.
import { describe, expect, test } from "bun:test";
import * as Y from "yjs";

interface Anchor {
  start: Uint8Array;
  end: Uint8Array;
}

const runOf = (doc: Y.Doc): Y.XmlText => (doc.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText;

/** The bytes a client stores: the start sticks to the next character, the end to the one before. */
function anchorOn(doc: Y.Doc, words: string): Anchor {
  const run = runOf(doc);
  const from = run.toString().indexOf(words);
  const at = (index: number, assoc: number) => Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(run, index, assoc));
  return { start: at(from, 0), end: at(from + words.length, -1) };
}

const positionIn = (doc: Y.Doc, bytes: Uint8Array) =>
  Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(bytes), doc);

/** The anchored text in `doc`, or null when either end finds nothing. */
function textAt(doc: Y.Doc, anchor: Anchor): string | null {
  const start = positionIn(doc, anchor.start);
  const end = positionIn(doc, anchor.end);
  if (start === null || end === null) return null;
  return runOf(doc).toString().slice(start.index, end.index);
}

describe("doc comment anchors across a restore", () => {
  test("an anchor made before the snapshot keeps its text, one on later text finds nothing", () => {
    const writer = new Y.Doc();
    const paragraph = new Y.XmlElement("paragraph");
    writer.getXmlFragment("default").insert(0, [paragraph]);
    paragraph.insert(0, [new Y.XmlText()]);
    runOf(writer).insert(0, "The launch moves to May.");

    const before = anchorOn(writer, "moves to May");
    const snapshot = Y.encodeStateAsUpdate(writer);

    // After the snapshot: text in front of the first anchor, and new text with its own anchor.
    runOf(writer).insert(0, "Update: ");
    runOf(writer).insert(runOf(writer).length, " Budget is frozen.");
    const after = anchorOn(writer, "Budget is frozen");
    expect(textAt(writer, before)).toBe("moves to May");
    expect(textAt(writer, after)).toBe("Budget is frozen");

    const restored = new Y.Doc();
    Y.applyUpdate(restored, snapshot);

    expect(textAt(restored, before)).toBe("moves to May");
    expect(positionIn(restored, after.start)).toBeNull();
    expect(positionIn(restored, after.end)).toBeNull();
  });
});
