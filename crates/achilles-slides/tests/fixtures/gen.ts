// Writes slide-seed.v1.bin, a stand-in for the seed the Slides screen makes: client id 1, a master,
// the six layouts and one title slide. Run from the repository root after
// `(cd apps/web && bun install --frozen-lockfile)`:
//   bun crates/achilles-slides/tests/fixtures/gen.ts
// The output is committed, so the Rust tests never run bun.

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// yjs comes from the web app's install: the repository root has no node_modules.
import * as Y from "../../../../apps/web/node_modules/yjs";

const COLORS = Object.fromEntries(
  ["dk1", "dk2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"]
    .map((name) => [name, "#102030"])
    .concat([
      ["lt1", "#FFFFFF"],
      ["lt2", "#EEEEEE"],
    ]),
);

/** A page or element with its shared types: a `body` or `notes` has one empty paragraph. */
function shared(entries: Record<string, unknown>): Y.Map<unknown> {
  const map = new Y.Map<unknown>();
  for (const [key, value] of Object.entries(entries)) {
    if (key === "body" || key === "notes") {
      const fragment = new Y.XmlFragment();
      fragment.insert(0, [new Y.XmlElement("paragraph")]);
      map.set(key, fragment);
    } else if (key === "elements") {
      const elements = new Y.Map<unknown>();
      for (const [id, element] of Object.entries(value as Record<string, Record<string, unknown>>)) {
        elements.set(id, shared(element));
      }
      map.set(key, elements);
    } else {
      map.set(key, value);
    }
  }
  return map;
}

const placeholder = (role: string, index: number, pos: string, frame?: number[]) => ({
  kind: "text",
  pos,
  ph: [role, index],
  ...(frame ? { frame } : {}),
  body: true,
});
const TITLE = [838200, 365125, 10515600, 1325563];
const BODY = [838200, 1825625, 10515600, 4351338];

const doc = new Y.Doc();
doc.clientID = 1;
doc.transact(() => {
  doc.getMap("settings").set("size", [12192000, 6858000]);
  const pages = doc.getMap("pages");
  pages.set(
    "master",
    shared({
      type: "master",
      pos: "V",
      colors: COLORS,
      fonts: { major: "Inter", minor: "Inter" },
      elements: { title: placeholder("title", 0, "V", TITLE), body: placeholder("body", 1, "W", BODY) },
    }),
  );
  const layouts = ["title", "content", "section", "two", "titleOnly", "empty"];
  layouts.forEach((name, at) => {
    const elements = name === "empty" ? {} : { title: placeholder("title", 0, "V", TITLE) };
    pages.set(`layout-${name}`, shared({ type: "layout", pos: `V${at + 1}`, parent: "master", elements }));
  });
  pages.set(
    "slide1",
    shared({
      type: "slide",
      pos: "V",
      parent: "layout-title",
      elements: { title: placeholder("title", 0, "V") },
      notes: true,
    }),
  );
});

const out = join(dirname(fileURLToPath(import.meta.url)), "slide-seed.v1.bin");
writeFileSync(out, Y.encodeStateAsUpdate(doc));
console.log(`the seed written to ${out}`);
