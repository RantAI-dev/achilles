// Writes apps/web/src/lib/__tests__/fixtures/slide-doc-cases.json, which the crate reads (from
// `parts`) and the web reader reads (from `updates`). Run from the repository root after
// `(cd apps/web && bun install --frozen-lockfile)`:
//   bun crates/achilles-slide-codec/tests/fixtures/gen.ts
// The output is committed, so the Rust tests never run bun. Each case has a fixed client id, so a
// second run gives the same bytes. `parts` is read back out of the document the updates come from.
// `deck` is written here by hand from the rules of docs/slides.md: never paste a reader's output.

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// yjs comes from the web app's install: the repository root has no node_modules.
import * as Y from "../../../../apps/web/node_modules/yjs";
import { cases } from "./cases";
import type { Json, Obj } from "./expect";

const OUT = "../../../../apps/web/src/lib/__tests__/fixtures/slide-doc-cases.json";
/** The keys of a page or element that hold a text body, and those that hold a Map of Maps. */
const BODIES = ["notes", "body"];
const MAPS = ["elements", "rows", "cols", "cells"];

export type Piece = string | [string, Obj] | { element: string };
export type Block = { name?: string; attrs?: Obj; content?: Piece[] };

function block({ name = "paragraph", attrs = {}, content = [] }: Block): Y.XmlElement {
  const element = new Y.XmlElement(name);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value as string);
  const children: (Y.XmlElement | Y.XmlText)[] = [];
  let text: Y.XmlText | null = null;
  let length = 0;
  for (const piece of content) {
    if (typeof piece === "object" && !Array.isArray(piece)) {
      children.push(new Y.XmlElement(piece.element));
      text = null;
      continue;
    }
    const [chunk, marks] = typeof piece === "string" ? [piece, {}] : piece;
    if (!text) {
      text = new Y.XmlText();
      children.push(text);
      length = 0;
    }
    text.insert(length, chunk, marks);
    length += chunk.length;
  }
  element.insert(0, children);
  return element;
}

/** A page, element, row, column or cell, complete with its shared types. */
function shared(entries: Obj): Y.Map<unknown> {
  const map = new Y.Map<unknown>();
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined) continue;
    if (BODIES.includes(key)) {
      const fragment = new Y.XmlFragment();
      fragment.insert(0, (value as Block[]).map(block));
      map.set(key, fragment);
    } else if (MAPS.includes(key)) {
      const inner = new Y.Map<unknown>();
      for (const [id, item] of Object.entries(value as Obj)) inner.set(id, shared(item as Obj));
      map.set(key, inner);
    } else {
      map.set(key, value);
    }
  }
  return map;
}

function readBlock(node: unknown): Json {
  const element = node as Y.XmlElement;
  const content = element.toArray().flatMap((child): Obj[] => {
    if (!(child instanceof Y.XmlText)) return [{ element: (child as Y.XmlElement).nodeName }];
    return child
      .toDelta()
      .map((d: { insert: string; attributes?: Obj }) => ({ text: d.insert, marks: d.attributes ?? {} }));
  });
  return { name: element.nodeName, attrs: element.getAttributes() as Obj, content };
}

/** What the document holds, as plain data. */
function read(value: unknown): Json {
  if (value instanceof Y.XmlFragment) return value.toArray().map(readBlock);
  if (value instanceof Y.Map) {
    return Object.fromEntries([...value.entries()].map(([key, item]) => [key, read(item)]));
  }
  return value as Json;
}

function build(test: (typeof cases)[number], clientId: number): Obj {
  const doc = new Y.Doc();
  doc.clientID = clientId;
  const updates: string[] = [];
  doc.on("update", (update: Uint8Array) => updates.push(Buffer.from(update).toString("base64")));
  const settings = doc.getMap("settings");
  const images = doc.getMap("images");
  const pages = doc.getMap<Y.Map<unknown>>("pages");
  const { doc: spec, then = [] } = test;
  if (spec.settings || spec.images) {
    doc.transact(() => {
      for (const [key, value] of Object.entries(spec.settings ?? {})) settings.set(key, value);
      for (const [key, value] of Object.entries(spec.images ?? {})) images.set(key, value);
    });
  }
  // A page comes complete in one transaction; what happens to it later is its own.
  for (const [id, page] of Object.entries(spec.pages ?? {})) {
    doc.transact(() => pages.set(id, shared(page as Obj)));
  }
  for (const step of then) doc.transact(() => step(pages));
  return {
    name: test.name,
    updates,
    parts: { settings: read(settings), images: read(images), pages: read(pages) },
    deck: test.deck,
    ...(test.skipped ? { skipped: test.skipped } : {}),
    ...(test.search === undefined ? {} : { search: test.search }),
  };
}

/** JSON with a value on one line when it fits. */
function pretty(value: Json, indent = ""): string {
  const flat = JSON.stringify(value);
  if (typeof value !== "object" || value === null || flat.length + indent.length <= 100) return flat;
  const inner = `${indent} `;
  const array = Array.isArray(value);
  const items = array
    ? value.map((item) => pretty(item, inner))
    : Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${pretty(item, inner)}`);
  const body = items.map((item) => inner + item).join(",\n");
  return `${array ? "[" : "{"}\n${body}\n${indent}${array ? "]" : "}"}`;
}

const out = join(dirname(fileURLToPath(import.meta.url)), OUT);
writeFileSync(out, `${pretty(cases.map((test, at) => build(test, 1000 + at)))}\n`);
console.log(`${cases.length} cases written to ${out}`);
