// Writes the Yjs v1 update fixtures, and the expected ProseMirror JSON of the valid ones, that the
// achilles-docs acceptance tests read. Run from the repository root after
// `(cd apps/web && bun install)`:
//   bun crates/achilles-docs/tests/fixtures/gen.ts
// The output is committed, so the Rust tests never run bun. Every fixture is built with a fixed
// client id, so regenerating gives the same bytes.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// yjs comes from the web app's install: the repository root has no node_modules.
import * as Y from "../../../../apps/web/node_modules/yjs";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = "default";
const BLOB_A = "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";
const BLOB_C = "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d92";
const LINK = {
  href: "https://example.com",
  target: "_blank",
  rel: "noopener noreferrer nofollow",
  class: null,
  title: null,
};

type Parent = Y.XmlFragment | Y.XmlElement;
type Run = [string, Record<string, unknown>?];

// Appends a y-tiptap style element: the node name, and each attribute set as an element attribute.
// Null attributes are omitted, as nullAttrsOmitted requires.
function element(parent: Parent, name: string, attrs: Record<string, unknown> = {}): Y.XmlElement {
  const el = new Y.XmlElement(name);
  parent.insert(parent.length, [el]);
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== null) el.setAttribute(key, value as string);
  }
  return el;
}

// Appends a block whose content is one XmlText. Each run is a string with its marks as format
// attributes, whose values are the mark's attrs object (markValueIsAttrsObject).
function block(parent: Parent, name: string, runs: Run[], attrs: Record<string, unknown> = {}): Y.XmlElement {
  const el = element(parent, name, attrs);
  const text = new Y.XmlText();
  el.insert(0, [text]);
  for (const [chunk, format] of runs) text.insert(text.length, chunk, format ?? {});
  return el;
}

// One full update of a fresh document with the given client id.
function full(clientId: number, fill: (doc: Y.Doc) => void): Uint8Array {
  const doc = new Y.Doc();
  doc.clientID = clientId;
  fill(doc);
  return Y.encodeStateAsUpdate(doc);
}

function write(name: string, bytes: Uint8Array): void {
  writeFileSync(join(here, `${name}.bin`), bytes);
}

function writeExpected(name: string, pm: unknown): void {
  writeFileSync(join(here, `${name}.pm.json`), `${JSON.stringify(pm, null, 2)}\n`);
}

// A doc node holding the given block nodes, as validate_y_fragment's expected output shows.
function doc(...content: unknown[]): unknown {
  return { type: "doc", content };
}

function para(...content: unknown[]): unknown {
  return { type: "paragraph", content };
}

function txt(text: string, marks?: unknown[]): unknown {
  return marks ? { type: "text", text, marks } : { type: "text", text };
}

// 101: a paragraph with plain text.
write("paragraph-plain", full(101, (d) => block(d.getXmlFragment(ROOT), "paragraph", [["Hello world"]])));
writeExpected("paragraph-plain", doc(para(txt("Hello world"))));

// 102: a heading whose level attribute is 2.
write("heading-level-2", full(102, (d) => block(d.getXmlFragment(ROOT), "heading", [["Title"]], { level: 2 })));
writeExpected("heading-level-2", doc({ type: "heading", attrs: { level: 2 }, content: [txt("Title")] }));

// 103: a bold run, and a run that is bold and a link. The link run's marks come out in markOrder
// (link before bold), as normalize_doc sorts them.
write(
  "marks-bold-link",
  full(103, (d) =>
    block(d.getXmlFragment(ROOT), "paragraph", [
      ["plain "],
      ["bold", { bold: {} }],
      ["link", { bold: {}, link: LINK }],
    ]),
  ),
);
writeExpected(
  "marks-bold-link",
  doc(
    para(
      txt("plain "),
      txt("bold", [{ type: "bold" }]),
      txt("link", [
        {
          type: "link",
          attrs: { class: null, href: "https://example.com", rel: "noopener noreferrer nofollow", target: "_blank", title: null },
        },
        { type: "bold" },
      ]),
    ),
  ),
);

// 104: a table of two rows and two cells each. The cells carry their colspan and rowspan.
write(
  "table-small",
  full(104, (d) => {
    const table = element(d.getXmlFragment(ROOT), "table");
    for (const row of [
      ["a", "b"],
      ["c", "d"],
    ]) {
      const tr = element(table, "tableRow");
      for (const cell of row) block(element(tr, "tableCell", { colspan: 1, rowspan: 1 }), "paragraph", [[cell]]);
    }
  }),
);
const cell = (text: string): unknown => ({
  type: "tableCell",
  attrs: { align: null, colspan: 1, colwidth: null, rowspan: 1 },
  content: [para(txt(text))],
});
writeExpected(
  "table-small",
  doc({
    type: "table",
    content: [
      { type: "tableRow", content: [cell("a"), cell("b")] },
      { type: "tableRow", content: [cell("c"), cell("d")] },
    ],
  }),
);

// 105: an image whose src is a lowercase blob path. Its alt, title, width and height are absent,
// so the codec fills them with null.
write("image-blob-valid", full(105, (d) => element(d.getXmlFragment(ROOT), "image", { src: `/v1/blobs/${BLOB_A}` })));
writeExpected("image-blob-valid", doc({
  type: "image",
  attrs: { alt: null, height: null, src: `/v1/blobs/${BLOB_A}`, title: null, width: null },
}));

// Invalid fixtures from here on: no expected JSON.

// 106: an image whose src is the blob: scheme, not the blob path.
write("image-blob-scheme-invalid", full(106, (d) => element(d.getXmlFragment(ROOT), "image", { src: `blob:${BLOB_A}` })));

// 107: a script element, which is not in the schema.
write("script-element-invalid", full(107, (d) => block(d.getXmlFragment(ROOT), "script", [["alert"]])));

// 108: a ContentAny child (42) written through getArray("default") into a copy of a document that
// holds one paragraph. The insert lands before the paragraph, so the child is at index 0.
{
  const base = full(108, (d) => block(d.getXmlFragment(ROOT), "paragraph", [["after"]]));
  const copy = new Y.Doc();
  copy.clientID = 109;
  Y.applyUpdate(copy, base);
  copy.getArray(ROOT).insert(0, [42]);
  write("content-any-before-paragraph-invalid", Y.encodeStateAsUpdate(copy));
}

// 110: a key written on the root "default" through getMap, where the root is a fragment.
write("root-map-key-invalid", full(110, (d) => d.getMap(ROOT).set("k", "v")));

// 111 and 112: a root "other" that is not declared. The first update creates it; the second changes
// an entry of it. Applied in that order, the second must be refused as a change to an existing root.
{
  const other = new Y.Doc();
  other.clientID = 111;
  other.getMap("other").set("k", "v1");
  write("other-root-create-invalid", Y.encodeStateAsUpdate(other));
  const before = Y.encodeStateVector(other);
  other.getMap("other").set("k", "v2");
  write("other-root-change-invalid", Y.encodeStateAsUpdate(other, before));
}

// 113: an update with an internal gap for one client. Three paragraphs are written in three
// transactions; the middle one's update is dropped and the other two merged. yjs writes a Skip
// for the missing clocks, so the third paragraph's origin is absent from the merged update.
{
  const gapDoc = new Y.Doc();
  gapDoc.clientID = 113;
  const updates: Uint8Array[] = [];
  gapDoc.on("update", (update: Uint8Array) => updates.push(update));
  const frag = gapDoc.getXmlFragment(ROOT);
  for (const word of ["first", "second", "third"]) {
    gapDoc.transact(() => block(frag, "paragraph", [[word]]));
  }
  const merged = Y.mergeUpdates([updates[0], updates[2]]);
  const structs = Y.decodeUpdate(merged).structs;
  if (!structs.some((s) => s.constructor.name === "Skip")) {
    throw new Error("the merged gap update has no Skip struct; the fixture would not test a gap");
  }
  write("gap-internal-skip", merged);
}

// 114 and 115: three blocks, an image with blob A, a paragraph "two", and an image with blob C. The
// second file is the diff of one edit inside the paragraph, an insert of "x" at its end.
{
  const threeDoc = new Y.Doc();
  threeDoc.clientID = 114;
  const frag = threeDoc.getXmlFragment(ROOT);
  threeDoc.transact(() => {
    element(frag, "image", { src: `/v1/blobs/${BLOB_A}` });
    block(frag, "paragraph", [["two"]]);
    element(frag, "image", { src: `/v1/blobs/${BLOB_C}` });
  });
  write("three-blocks-base", Y.encodeStateAsUpdate(threeDoc));
  const before = Y.encodeStateVector(threeDoc);
  const paragraph = frag.get(1) as Y.XmlElement;
  const text = paragraph.get(0) as Y.XmlText;
  text.insert(text.length, "x", {});
  write("three-blocks-edit-block-2", Y.encodeStateAsUpdate(threeDoc, before));
}

// Honest traffic groups (W4-3): real Yjs documents, one server-bound update sequence
// per group on a fresh server document. The Rust test in tests/honest.rs applies every
// step through the full pipeline and expects it to pass: if real Yjs traffic is refused,
// the grammar is wrong, not the traffic. Every group builds only documents the schema
// allows, and wraps each user action in one transaction, as y-tiptap sends one editor
// change per transaction: a half-built block (a heading with no level yet, a quote holding
// a bare text) never reaches the server.
const honestDir = join(here, "honest");
mkdirSync(honestDir, { recursive: true });
const honestGroups: { name: string; steps: string[] }[] = [];
let stepCounter = 0;
function honestGroup(name: string, updates: Uint8Array[]): void {
  const steps: string[] = [];
  for (const update of updates) {
    const file = `step-${String(stepCounter++).padStart(3, "0")}.bin`;
    writeFileSync(join(honestDir, file), update);
    steps.push(file);
  }
  honestGroups.push({ name, steps });
}
function capture(doc: Y.Doc): Uint8Array[] {
  const out: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array) => out.push(update));
  return out;
}
function textOf(parent: Y.XmlElement): Y.XmlText {
  return parent.get(0) as Y.XmlText;
}

// Appends a complete text block inside the caller transaction. Unlike the fixture
// block() above, this never puts a bare XmlText into a container that wants elements.
function appendTextBlock(
  parent: Parent,
  name: string,
  runs: Run[],
  attrs: Record<string, unknown> = {},
): Y.XmlElement {
  const el = element(parent, name, attrs);
  const text = new Y.XmlText();
  el.insert(0, [text]);
  for (const [chunk, format] of runs) text.insert(text.length, chunk, format ?? {});
  return el;
}
function appendQuote(parent: Parent, innerText: string): Y.XmlElement {
  const quote = element(parent, "blockquote");
  appendTextBlock(quote, "paragraph", [[innerText]]);
  return quote;
}
function quoteDocument(clientId: number): { doc: Y.Doc; frag: Y.XmlFragment } {
  const doc = new Y.Doc();
  doc.clientID = clientId;
  const frag = doc.getXmlFragment(ROOT);
  doc.transact(() => {
    appendQuote(frag, "quoted");
    appendTextBlock(frag, "paragraph", [["after"]]);
  });
  return { doc, frag };
}
function syncedCopy(clientId: number, state: Uint8Array): { doc: Y.Doc; frag: Y.XmlFragment } {
  const doc = new Y.Doc();
  doc.clientID = clientId;
  Y.applyUpdate(doc, state);
  return { doc, frag: doc.getXmlFragment(ROOT) };
}

// The ContentAny value counts in an update, read back through Yjs's own decoder: the
// attribute group asserts the merged shape with this instead of trusting the scenario.
function contentAnyCounts(update: Uint8Array): number[] {
  const decoded = Y.decodeUpdate(update) as unknown as {
    structs: { content?: { content?: unknown[]; arr?: unknown[] } }[];
  };
  const counts: number[] = [];
  for (const struct of decoded.structs) {
    const arr = struct.content?.content ?? struct.content?.arr;
    if (Array.isArray(arr)) counts.push(arr.length);
  }
  return counts;
}

// Typing: a paragraph, then one character at a time.
{
  const doc = new Y.Doc();
  doc.clientID = 201;
  const updates = capture(doc);
  const frag = doc.getXmlFragment(ROOT);
  let paragraph!: Y.XmlElement;
  doc.transact(() => {
    paragraph = appendTextBlock(frag, "paragraph", [["h"]]);
  });
  const text = textOf(paragraph);
  doc.transact(() => text.insert(text.length, "i"));
  doc.transact(() => text.insert(text.length, "!"));
  honestGroup("typing", updates);
}

// Splitting a paragraph: the tail moves to a new paragraph after it.
{
  const doc = new Y.Doc();
  doc.clientID = 202;
  const updates = capture(doc);
  const frag = doc.getXmlFragment(ROOT);
  let first!: Y.XmlElement;
  doc.transact(() => {
    first = appendTextBlock(frag, "paragraph", [["hello world"]]);
  });
  doc.transact(() => {
    appendTextBlock(frag, "paragraph", [[" world"]]);
    textOf(first).delete(5, 6);
  });
  honestGroup("split-paragraph", updates);
}

// Marks on and off: bold inserted, then ended with a null, then a link.
{
  const doc = new Y.Doc();
  doc.clientID = 203;
  const updates = capture(doc);
  const frag = doc.getXmlFragment(ROOT);
  let paragraph!: Y.XmlElement;
  doc.transact(() => {
    paragraph = appendTextBlock(frag, "paragraph", [["plain "]]);
  });
  const text = textOf(paragraph);
  doc.transact(() => text.insert(text.length, "bold", { bold: {} }));
  doc.transact(() => text.insert(text.length, " off", { bold: null }));
  doc.transact(() => text.insert(text.length, " link", { link: LINK }));
  honestGroup("marks-on-off", updates);
}

// An attribute changed three times in one transaction, UndoManager attached. The
// first value is stored before the manager exists, and the manager is scoped to the
// fragment itself, new Y.UndoManager(frag) with its default tracked origins: local
// transactions carry no origin, so a trackedOrigins set never matches and tracks
// nothing. With the fragment scope the triple change arrives as one merged
// ContentAny [2, 3] (deleted by the third set) beside ContentAny [2]; the assertion
// proves the sent update holds it. Plain events are sent for every step, then a full
// state as its own group, as a new replica receiving the document would get it.
{
  const doc = new Y.Doc();
  doc.clientID = 204;
  const updates = capture(doc);
  const frag = doc.getXmlFragment(ROOT);
  let heading!: Y.XmlElement;
  doc.transact(() => {
    heading = appendTextBlock(frag, "heading", [["Title"]], { level: 1 });
  });
  const undoManager = new Y.UndoManager(frag);
  doc.transact(() => {
    heading.setAttribute("level", 2);
    heading.setAttribute("level", 3);
    heading.setAttribute("level", 2);
  });
  const triple = updates[updates.length - 1] as Uint8Array;
  const counts = contentAnyCounts(triple);
  if (!counts.includes(2)) {
    throw new Error(
      `attribute-changed-thrice: expected a merged ContentAny [2, 3], got counts ${counts.join(",")}`,
    );
  }
  undoManager.undo();
  undoManager.redo();
  honestGroup("attribute-changed-thrice", updates);
  honestGroup("attribute-full-state-new-replica", [Y.encodeStateAsUpdate(doc)]);
}

// A table edit: the table is built complete in one transaction, then a cell gains a character.
{
  const doc = new Y.Doc();
  doc.clientID = 205;
  const updates = capture(doc);
  const frag = doc.getXmlFragment(ROOT);
  let text!: Y.XmlText;
  doc.transact(() => {
    const table = element(frag, "table");
    const row = element(table, "tableRow");
    const cell = element(row, "tableCell", { colspan: 1, rowspan: 1 });
    const paragraph = appendTextBlock(cell, "paragraph", [["a"]]);
    text = textOf(paragraph);
  });
  doc.transact(() => text.insert(text.length, "!"));
  honestGroup("table-edit", updates);
}

// Undo and redo of a deleted quote with an UndoManager scoped to the fragment, as in
// the attribute group. The asserts prove undo() really puts the quote back in the
// fragment (and redo() removes it again) before any update is sent.
{
  const doc = new Y.Doc();
  doc.clientID = 206;
  const updates = capture(doc);
  const frag = doc.getXmlFragment(ROOT);
  doc.transact(() => {
    appendQuote(frag, "quoted");
    appendTextBlock(frag, "paragraph", [["after"]]);
  });
  const undoManager = new Y.UndoManager(frag);
  doc.transact(() => frag.delete(0, 1));
  undoManager.undo();
  const restored = frag.get(0) as Y.XmlElement;
  if (
    frag.length !== 2 ||
    restored?.nodeName !== "blockquote" ||
    (restored.get(0) as Y.XmlElement)?.get(0)?.toString() !== "quoted"
  ) {
    throw new Error("undo-redo-deleted-block: undo did not restore the quote");
  }
  undoManager.redo();
  if (frag.length !== 1) {
    throw new Error("undo-redo-deleted-block: redo did not delete the quote again");
  }
  honestGroup("undo-redo-deleted-block", updates);
}

// Two clients at once: B deletes the quote A is adding paragraphs to. The server applies
// B's delete first, then A's concurrent add under the deleted quote.
{
  const base = quoteDocument(207);
  const baseState = Y.encodeStateAsUpdate(base.doc);
  const other = syncedCopy(208, baseState);
  const beforeDelete = Y.encodeStateVector(other.doc);
  other.doc.transact(() => other.frag.delete(0, 1));
  const deleteUpdate = Y.encodeStateAsUpdate(other.doc, beforeDelete);
  const beforeAdd = Y.encodeStateVector(base.doc);
  const quote = base.frag.get(0) as Y.XmlElement;
  base.doc.transact(() => {
    appendTextBlock(quote, "paragraph", [["late"]]);
  });
  const addUpdate = Y.encodeStateAsUpdate(base.doc, beforeAdd);
  honestGroup("concurrent-delete-applied-first", [baseState, deleteUpdate, addUpdate]);
}
// The same pair with the server applying the add first.
{
  const base = quoteDocument(209);
  const baseState = Y.encodeStateAsUpdate(base.doc);
  const other = syncedCopy(210, baseState);
  const beforeDelete = Y.encodeStateVector(other.doc);
  other.doc.transact(() => other.frag.delete(0, 1));
  const deleteUpdate = Y.encodeStateAsUpdate(other.doc, beforeDelete);
  const beforeAdd = Y.encodeStateVector(base.doc);
  const quote = base.frag.get(0) as Y.XmlElement;
  base.doc.transact(() => {
    appendTextBlock(quote, "paragraph", [["late"]]);
  });
  const addUpdate = Y.encodeStateAsUpdate(base.doc, beforeAdd);
  honestGroup("concurrent-delete-applied-last", [baseState, addUpdate, deleteUpdate]);
}

// A block added and deleted before the first send.
{
  const doc = new Y.Doc();
  doc.clientID = 211;
  const frag = doc.getXmlFragment(ROOT);
  doc.transact(() => {
    appendTextBlock(frag, "paragraph", [["temp"]]);
    frag.delete(0, 1);
  });
  honestGroup("added-and-deleted-before-send", [Y.encodeStateAsUpdate(doc)]);
}

// Several updates merged into one.
{
  const doc = new Y.Doc();
  doc.clientID = 212;
  const updates = capture(doc);
  const frag = doc.getXmlFragment(ROOT);
  let paragraph!: Y.XmlElement;
  doc.transact(() => {
    paragraph = appendTextBlock(frag, "paragraph", [["one"]]);
  });
  doc.transact(() => {
    appendTextBlock(frag, "paragraph", [["two"]]);
  });
  const text = textOf(paragraph);
  doc.transact(() => text.insert(text.length, "!"));
  honestGroup("merge-updates", [Y.mergeUpdates(updates)]);
}

// A client that deleted a quote sends its whole state to a server that still has it.
{
  const base = quoteDocument(213);
  const baseState = Y.encodeStateAsUpdate(base.doc);
  const other = syncedCopy(214, baseState);
  other.doc.transact(() => other.frag.delete(0, 1));
  honestGroup("whole-state-after-delete", [baseState, Y.encodeStateAsUpdate(other.doc)]);
}

// A client sends again an update whose block the server has since deleted.
{
  const doc = new Y.Doc();
  doc.clientID = 215;
  const frag = doc.getXmlFragment(ROOT);
  doc.transact(() => {
    appendTextBlock(frag, "paragraph", [["keep"]]);
    appendTextBlock(frag, "paragraph", [["drop"]]);
  });
  const baseState = Y.encodeStateAsUpdate(doc);
  const other = syncedCopy(216, baseState);
  const beforeDelete = Y.encodeStateVector(other.doc);
  other.doc.transact(() => other.frag.delete(1, 1));
  const deleteUpdate = Y.encodeStateAsUpdate(other.doc, beforeDelete);
  honestGroup("resend-after-delete", [baseState, deleteUpdate, baseState]);
}

// A full state after garbage collection, then a small edit.
{
  const doc = new Y.Doc();
  doc.clientID = 217;
  const frag = doc.getXmlFragment(ROOT);
  let first!: Y.XmlElement;
  doc.transact(() => {
    first = appendTextBlock(frag, "paragraph", [["keep"]]);
    appendTextBlock(frag, "paragraph", [["drop"]]);
  });
  doc.transact(() => frag.delete(1, 1));
  const afterGc = Y.encodeStateAsUpdate(doc);
  const before = Y.encodeStateVector(doc);
  const text = textOf(first);
  doc.transact(() => text.insert(text.length, "!"));
  honestGroup("full-state-after-gc", [afterGc, Y.encodeStateAsUpdate(doc, before)]);
}

writeFileSync(join(honestDir, "manifest.json"), `${JSON.stringify(honestGroups, null, 2)}\n`);
