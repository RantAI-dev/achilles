// Writes the Yjs v1 update fixtures, and the expected ProseMirror JSON of the valid ones, that the
// achilles-docs acceptance tests read. Run from the repository root after
// `(cd apps/web && bun install)`:
//   bun crates/achilles-docs/tests/fixtures/gen.ts
// The output is committed, so the Rust tests never run bun. Every fixture is built with a fixed
// client id, so regenerating gives the same bytes.

import { writeFileSync } from "node:fs";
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
