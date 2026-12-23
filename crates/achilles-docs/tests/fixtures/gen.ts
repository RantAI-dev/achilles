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

// One seeded three-client session (W4-3 PR A2 fix 8): three replicas edit one document
// in turns, some of them offline, with the full range of editor operations — paste and
// drag-clone, split and join, marks, attribute writes, image resize, table edits,
// undo/redo including after remote edits, and reconnects that resend whole states.
// Every local change reaches the server (and the other online replicas) as one update
// step, in the order it happened, exactly as the room would receive it.
async function seededThreeClientSession(): Promise<void> {
  const clients = [11, 18, 25].map((clientID) => {
    const doc = new Y.Doc({ clientID });
    const frag = doc.getXmlFragment("default");
    const um = new Y.UndoManager(frag, { captureTimeout: 500 });
    return { doc, frag, um, online: true, inbox: [] as Uint8Array[] };
  });
  const server = new Y.Doc();
  const steps: Uint8Array[] = [];
  const send = (update: Uint8Array) => steps.push(update);
  type Client = (typeof clients)[number];
  const toServer = (from: Client, update: Uint8Array) => {
    send(update);
    Y.applyUpdate(server, update, "net");
    for (const other of clients) {
      if (other === from) continue;
      if (other.online) Y.applyUpdate(other.doc, update, "net");
      else other.inbox.push(update);
    }
  };
  for (const c of clients) {
    c.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "net") toServer(c, update);
    });
  }
  let seed = 987654321;
  const rnd = () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const ri = (n: number) => Math.floor(rnd() * n);
  const pick = <T,>(arr: T[]): T => arr[ri(arr.length)];
  const WORDS = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "hello world", "café", "naïve", "résumé", "Zürich", "😀", "👨‍👩‍👧", "one", "two", "three"];
  const word = () => pick(WORDS);
  const el = (name: string, text?: string, attrs: Record<string, unknown> = {}): Y.XmlElement => {
    const e = new Y.XmlElement(name);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== null) e.setAttribute(k, v);
    }
    if (text !== undefined) {
      e.insert(0, [new Y.XmlText(text)]);
    }
    return e;
  };
  const push = (parent: Y.XmlFragment | Y.XmlElement, child: Y.XmlElement) =>
    parent.insert(parent.length, [child]);
  const makeCell = (text: string): Y.XmlElement => {
    const cell = el("tableCell", undefined, { colspan: 1, rowspan: 1 });
    cell.insert(0, [el("paragraph", text)]);
    return cell;
  };
  const cloneEl = (src: Y.XmlElement): Y.XmlElement => {
    const copy = new Y.XmlElement(src.nodeName);
    for (const [k, v] of Object.entries(src.getAttributes())) copy.setAttribute(k, v);
    for (const child of src.toArray()) {
      if (child instanceof Y.XmlText) {
        copy.insert(copy.length, [new Y.XmlText(child.toString())]);
      } else if (child instanceof Y.XmlElement) {
        copy.insert(copy.length, [cloneEl(child)]);
      }
    }
    return copy;
  };
  // A position that does not split a surrogate pair, as an editor would never choose one.
  const safePos = (text: Y.XmlText, pos: number): number => {
    let p = Math.max(0, Math.min(pos, text.length));
    while (p > 0 && p < text.length) {
      const code = text.toString().charCodeAt(p);
      if (code >= 0xdc00 && code <= 0xdfff) p -= 1;
      else break;
    }
    return p;
  };
  interface TextRef {
    owner: Y.XmlElement;
    text: Y.XmlText;
    ancestors: string[];
  }
  const collect = (c: Client): { els: Y.XmlElement[]; texts: TextRef[] } => {
    const els: Y.XmlElement[] = [];
    const texts: TextRef[] = [];
    const walk = (node: Y.XmlElement, ancestors: string[]) => {
      els.push(node);
      for (const child of node.toArray()) {
        if (child instanceof Y.XmlText) texts.push({ owner: node, text: child, ancestors });
        else if (child instanceof Y.XmlElement) walk(child, [...ancestors, node.nodeName]);
      }
    };
    for (const child of c.frag.toArray()) {
      if (child instanceof Y.XmlElement) walk(child, []);
    }
    return { els, texts };
  };
  const attrsFor = (node: Y.XmlElement): string[] => {
    switch (node.nodeName) {
      case "heading":
        return ["level"];
      case "image":
        return ["src", "alt", "width", "height"];
      case "tableCell":
        return ["colspan", "rowspan", "colwidth"];
      case "taskItem":
        return ["checked"];
      case "mention":
        return ["label"];
      case "codeBlock":
        return ["language"];
      default:
        return [];
    }
  };
  const valueFor = (attr: string): unknown => {
    switch (attr) {
      case "level":
        return 1 + ri(3);
      case "width":
      case "height":
        return 10 + ri(90);
      case "colspan":
      case "rowspan":
        return 1 + ri(3);
      case "colwidth":
        return pick([40, 80, 120]);
      case "checked":
        return rnd() < 0.5;
      case "language":
        return pick(["js", "rust", "text"]);
      case "label":
      case "alt":
        return word();
      case "src":
        return `/v1/blobs/${BLOB_A}`;
      default:
        return word();
    }
  };
  const opsSeen = new Set<string>();
  const bare = new Set(["undo", "undoTwice", "redo", "undoAfterRemote", "reconnectPlain", "reconnectMerged"]);
  const runOp = (c: Client, label: string): void => {
    opsSeen.add(label);
    const body = () => {
      const { els, texts } = collect(c);
      const frag = c.frag;
      switch (label) {
        case "seedPara":
          push(frag, el("paragraph", word()));
          break;
        case "seedHead":
          push(frag, el("heading", word(), { level: 1 + ri(3) }));
          break;
        case "seedQuote": {
          const quote = new Y.XmlElement("blockquote");
          push(quote, el("paragraph", word()));
          push(frag, quote);
          break;
        }
        case "seedTable": {
          const row = new Y.XmlElement("tableRow");
          push(row, makeCell(word()));
          const table = new Y.XmlElement("table");
          push(table, row);
          push(frag, table);
          break;
        }
        case "seedImage":
          push(frag, el("image", undefined, { src: `/v1/blobs/${BLOB_A}`, alt: "", width: 10, height: 10 }));
          break;
        case "appendText": {
          if (texts.length === 0) push(frag, el("paragraph", word()));
          else {
            const t = pick(texts).text;
            t.insert(safePos(t, ri(t.length + 1)), word());
          }
          break;
        }
        case "deleteText": {
          const usable = texts.filter((t) => t.text.length > 1);
          if (usable.length === 0) push(frag, el("paragraph", word()));
          else {
            const t = pick(usable).text;
            const pos = safePos(t, ri(t.length - 1));
            const end = safePos(t, pos + 1);
            if (end > pos) t.delete(pos, end - pos);
          }
          break;
        }
        case "splitPara": {
          const usable = texts.filter(
            (t) => (t.owner.nodeName === "paragraph" || t.owner.nodeName === "heading") && t.text.length > 1 && t.ancestors.length === 0,
          );
          if (usable.length === 0) push(frag, el("paragraph", word()));
          else {
            const { owner, text } = pick(usable);
            const idx = frag.toArray().indexOf(owner);
            const at = safePos(text, 1 + ri(text.length - 1));
            const tail = text.toString().slice(at);
            text.delete(at, text.length - at);
            frag.insert(idx + 1, [el(owner.nodeName, tail, owner.getAttributes())]);
          }
          break;
        }
        case "joinParas": {
          const children = frag.toArray();
          const pairs: number[] = [];
          for (let i = 0; i + 1 < children.length; i++) {
            const a = children[i];
            const b = children[i + 1];
            if (
              a instanceof Y.XmlElement && a.nodeName === "paragraph" && a.firstChild instanceof Y.XmlText &&
              b instanceof Y.XmlElement && b.nodeName === "paragraph" && b.firstChild instanceof Y.XmlText
            ) pairs.push(i);
          }
          if (pairs.length === 0) push(frag, el("paragraph", word()));
          else {
            const idx = pick(pairs);
            const first = children[idx] as Y.XmlElement;
            const second = children[idx + 1] as Y.XmlElement;
            const firstText = first.firstChild as Y.XmlText;
            const tail = (second.firstChild as Y.XmlText).toString();
            frag.delete(idx + 1, 1);
            if (tail) firstText.insert(firstText.length, tail);
          }
          break;
        }
        case "toggleMark": {
          // Marks never sit on code-block text in the schema, so editors never write them there.
          const usable = texts.filter((t) => t.text.length > 0 && t.owner.nodeName !== "codeBlock");
          if (usable.length === 0) push(frag, el("paragraph", word()));
          else {
            const t = pick(usable).text;
            const pos = safePos(t, ri(t.length));
            if (rnd() < 0.5) t.format(pos, 1, { bold: {} });
            else t.format(pos, 1, { bold: null });
          }
          break;
        }
        case "markAcross": {
          const usable = texts.filter((t) => t.text.length > 0 && t.owner.nodeName !== "codeBlock");
          if (usable.length === 0) push(frag, el("paragraph", word()));
          else {
            const t = pick(usable).text;
            const attrs = { bold: {}, link: { href: "https://example.com", title: null } };
            if (rnd() < 0.5) t.format(0, t.length, attrs);
            else t.format(0, t.length, { bold: null, link: null });
          }
          break;
        }
        case "setAttrOnce": {
          const usable = els.filter((e) => attrsFor(e).length > 0);
          if (usable.length === 0) push(frag, el("heading", word(), { level: 2 }));
          else {
            const e = pick(usable);
            const attr = pick(attrsFor(e));
            e.setAttribute(attr, valueFor(attr));
          }
          break;
        }
        case "setAttrThrice": {
          const usable = els.filter((e) => attrsFor(e).length > 0);
          if (usable.length === 0) push(frag, el("heading", word(), { level: 2 }));
          else {
            const e = pick(usable);
            const attr = pick(attrsFor(e));
            for (let i = 0; i < 3; i++) e.setAttribute(attr, valueFor(attr));
          }
          break;
        }
        case "attrOff": {
          // Removing an attribute deletes its newest value, so required attributes
          // (an image's src, a mention's label) must never be the ones removed: the
          // resulting document would not be one the schema allows.
          const removable = (e: Y.XmlElement) => attrsFor(e).filter((a) => a !== "src" && a !== "label");
          const usable = els.filter((e) => removable(e).length > 0);
          if (usable.length === 0) push(frag, el("heading", word(), { level: 2 }));
          else {
            const e = pick(usable);
            const attr = pick(removable(e));
            e.setAttribute(attr, valueFor(attr));
            e.removeAttribute(attr);
          }
          break;
        }
        case "removeBlock":
          if (frag.length > 1) frag.delete(ri(frag.length), 1);
          else push(frag, el("paragraph", word()));
          break;
        case "clonePaste": {
          if (els.length === 0) push(frag, el("paragraph", word()));
          else {
            const idx = ri(frag.length);
            frag.insert(idx + 1, [cloneEl(frag.toArray()[idx] as Y.XmlElement)]);
          }
          break;
        }
        case "dragClone": {
          if (els.length === 0) push(frag, el("paragraph", word()));
          else {
            const idx = ri(frag.length);
            const copy = cloneEl(frag.toArray()[idx] as Y.XmlElement);
            frag.insert(idx + 1, [copy]);
            frag.delete(idx, 1);
          }
          break;
        }
        case "undo":
          c.um.undo();
          break;
        case "undoTwice":
          c.um.undo();
          c.um.undo();
          break;
        case "redo":
          c.um.redo();
          break;
        case "undoAfterRemote": {
          const peer = clients[(clients.indexOf(c) + 1) % clients.length];
          const peerTexts = collect(peer).texts;
          if (peerTexts.length > 0) {
            const t = pick(peerTexts).text;
            peer.doc.transact(() => t.insert(safePos(t, t.length), "!"));
          }
          c.um.undo();
          break;
        }
        case "offlineGo":
          c.online = false;
          break;
        case "reconnectPlain": {
          c.online = true;
          const missing = Y.encodeStateAsUpdate(c.doc, Y.encodeStateVector(server));
          for (const u of c.inbox) Y.applyUpdate(c.doc, u, "net");
          c.inbox = [];
          toServer(c, missing);
          break;
        }
        case "reconnectMerged": {
          c.online = true;
          const merged = Y.mergeUpdates([
            ...c.inbox,
            Y.encodeStateAsUpdate(c.doc, Y.encodeStateVector(server)),
          ]);
          c.inbox = [];
          Y.applyUpdate(c.doc, merged, "net");
          toServer(c, merged);
          break;
        }
        case "insertEmoji": {
          const usable = texts.filter((t) => t.owner.nodeName === "paragraph");
          if (usable.length === 0) push(frag, el("paragraph", word()));
          else {
            const t = pick(usable).text;
            t.insert(safePos(t, ri(t.length + 1)), pick(["😀é", "👨‍👩‍👧", "café "]));
          }
          break;
        }
        case "insertNested": {
          const usable = texts.filter(
            (t) =>
              t.owner.nodeName === "heading" ||
              t.owner.nodeName === "codeBlock" ||
              (t.owner.nodeName === "paragraph" && t.ancestors.includes("blockquote")),
          );
          if (usable.length === 0) push(frag, el("heading", word(), { level: 2 }));
          else {
            const t = pick(usable).text;
            t.insert(safePos(t, ri(t.length + 1)), word());
          }
          break;
        }
        case "hardBreak": {
          const usable = texts.filter((t) => t.owner.nodeName === "paragraph" && t.ancestors.length === 0);
          if (usable.length === 0) push(frag, el("paragraph", word()));
          else {
            const t = pick(usable).text;
            t.insertEmbed(safePos(t, ri(t.length + 1)), new Y.XmlElement("hardBreak"));
          }
          break;
        }
        case "taskToggle": {
          const tasks = els.filter((e) => e.nodeName === "taskItem");
          if (tasks.length === 0) {
            const item = el("taskItem", undefined, { checked: false });
            push(item, el("paragraph", word()));
            const list = el("taskList");
            push(list, item);
            push(frag, list);
          } else {
            const e = pick(tasks);
            e.setAttribute("checked", e.getAttribute("checked") !== true);
          }
          break;
        }
        case "imageResize": {
          const images = els.filter((e) => e.nodeName === "image");
          if (images.length === 0) push(frag, el("image", undefined, { src: `/v1/blobs/${BLOB_A}`, alt: "", width: 10, height: 10 }));
          else {
            const e = pick(images);
            e.setAttribute("width", valueFor("width"));
            e.setAttribute("height", valueFor("height"));
          }
          break;
        }
        case "tableCellEdit": {
          const usable = texts.filter((t) => t.ancestors.includes("tableCell"));
          if (usable.length === 0) {
            const row = new Y.XmlElement("tableRow");
            push(row, makeCell(word()));
            const table = new Y.XmlElement("table");
            push(table, row);
            push(frag, table);
          } else {
            const t = pick(usable).text;
            t.insert(safePos(t, ri(t.length + 1)), word());
          }
          break;
        }
        case "mentionInsert": {
          const usable = texts.filter((t) => t.owner.nodeName === "paragraph");
          if (usable.length === 0) push(frag, el("paragraph", word()));
          else {
            const t = pick(usable).text;
            t.insertEmbed(
              safePos(t, ri(t.length + 1)),
              el("mention", undefined, { id: BLOB_A, label: "Ada", mentionSuggestionChar: "@" }),
            );
          }
          break;
        }
        case "codeToggle": {
          const paras = els.filter(
            (e) => e.nodeName === "paragraph" && e.firstChild instanceof Y.XmlText && frag.toArray().includes(e),
          );
          if (paras.length === 0) push(frag, el("paragraph", word()));
          else {
            const e = pick(paras);
            const idx = frag.toArray().indexOf(e);
            const text = (e.firstChild as Y.XmlText).toString();
            frag.delete(idx, 1);
            frag.insert(idx, [el("codeBlock", text, { language: "js" })]);
          }
          break;
        }
        default:
          push(frag, el("paragraph", word()));
      }
    };
    if (bare.has(label)) body();
    else c.doc.transact(body);
  };
  const labels = [
    "seedPara", "seedHead", "seedQuote", "seedTable", "seedImage", "appendText", "deleteText",
    "splitPara", "joinParas", "toggleMark", "markAcross", "setAttrOnce", "setAttrThrice",
    "attrOff", "removeBlock", "clonePaste", "dragClone", "undo", "undoTwice", "redo",
    "undoAfterRemote", "offlineGo", "reconnectPlain", "reconnectMerged", "insertEmoji",
    "insertNested", "hardBreak", "taskToggle", "imageResize", "tableCellEdit", "mentionInsert",
    "codeToggle",
  ];
  for (let i = 0; i < 215; i++) {
    runOp(pick(clients), pick(labels));
  }
  for (const c of clients) {
    if (!c.online) runOp(c, rnd() < 0.5 ? "reconnectPlain" : "reconnectMerged");
  }
  const missing = labels.filter((label) => !opsSeen.has(label));
  if (missing.length > 0) throw new Error(`seeded session missed ops: ${missing.join(", ")}`);
  honestGroup("seeded-three-client-session", steps);
}

await seededThreeClientSession();

writeFileSync(join(honestDir, "manifest.json"), `${JSON.stringify(honestGroups, null, 2)}\n`);

// Update sequences for tests/update_cost.rs. Each group starts with the update that builds its
// document and goes on with one update per user action. `blocks` is the number of top-level blocks
// at the end.
const costDir = join(here, "cost");
mkdirSync(costDir, { recursive: true });
const costGroups: { name: string; steps: string[]; blocks: number }[] = [];
function costGroup(name: string, clientId: number, size: number, act: (doc: Y.Doc, frag: Y.XmlFragment) => void): void {
  const doc = new Y.Doc();
  doc.clientID = clientId;
  const updates = capture(doc);
  const frag = doc.getXmlFragment(ROOT);
  doc.transact(() => {
    for (let i = 0; i < size; i++) appendTextBlock(frag, "paragraph", [[`line ${i} of the document`]]);
  });
  act(doc, frag);
  const steps = updates.map((update, step) => {
    const file = `${name}-${step}.bin`;
    writeFileSync(join(costDir, file), update);
    return file;
  });
  costGroups.push({ name, steps, blocks: frag.length });
}

costGroup("delete-all-undo", 401, 200, (doc, frag) => {
  const undoManager = new Y.UndoManager(frag);
  doc.transact(() => frag.delete(0, frag.length));
  undoManager.undo();
  undoManager.redo();
  undoManager.undo();
});

costGroup("paste", 402, 100, (doc, frag) => {
  doc.transact(() => {
    for (let i = 0; i < 200; i++) {
      const block = new Y.XmlElement("paragraph");
      frag.insert(50 + i, [block]);
      const text = new Y.XmlText();
      block.insert(0, [text]);
      text.insert(0, `pasted line ${i}`);
    }
  });
});

costGroup("format-change", 403, 100, (doc, frag) => {
  const texts = () => frag.toArray().map((block) => textOf(block as Y.XmlElement));
  doc.transact(() => {
    for (const text of texts()) text.format(0, 6, { bold: {} });
  });
  doc.transact(() => {
    for (const text of texts()) text.format(2, 8, { italic: {} });
  });
  doc.transact(() => {
    for (const text of texts()) text.format(3, 2, { bold: null });
  });
});

writeFileSync(join(costDir, "manifest.json"), `${JSON.stringify(costGroups, null, 2)}\n`);
