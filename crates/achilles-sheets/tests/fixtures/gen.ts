// Writes the sheet fixtures with real Yjs: the seed (sheet-seed.v1.bin) and the cases that the
// achilles-sheets fixture tests and the web read. Run from the repository root after
// `(cd apps/web && bun install)`:
//   bun crates/achilles-sheets/tests/fixtures/gen.ts
// The output is committed, so the Rust tests never run bun. Every client has a fixed id, so
// regenerating gives the same bytes: the seed is client 1, a base (as the server's import writes it)
// client 2, the people editing clients 10 and 11. writer.ts holds the writing rules, reader.ts an
// independent reader whose result is the expected workbook of each case.

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { read } from "./reader.ts";
import {
  appendIds,
  appendRaw,
  Client,
  createSheet,
  deleteAxis,
  deleteSheet,
  insertAxis,
  paste,
  setCells,
  setEntries,
  setMerge,
  setSheetKey,
  Y,
} from "./writer.ts";

const here = dirname(fileURLToPath(import.meta.url));
const WEB_CASES = join(here, "../../../../apps/web/src/lib/__tests__/fixtures/sheet-doc-cases.json");
const SERVER = 2;
const A = 10;
const B = 11;

/** `prefix1` to `prefixN`. */
const series = (prefix: string, count: number): string[] => Array.from({ length: count }, (_, i) => `${prefix}${i + 1}`);
const state = (client: Client): Uint8Array => Y.encodeStateAsUpdate(client.doc);
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

/** The document the server ends with, after the base and every update in order. */
function server(base: Uint8Array | null, updates: Uint8Array[]): Y.Doc {
  const doc = new Y.Doc();
  if (base) Y.applyUpdate(doc, base);
  for (const update of updates) Y.applyUpdate(doc, update);
  if (doc.store.pendingStructs || doc.store.pendingDs) throw new Error("the updates leave pending content");
  return doc;
}

interface Ref {
  sheet: number;
  formula: string;
  resolved: { top: number; left: number; bottom: number; right: number };
}

const cases: string[] = [];

function emit(name: string, base: Uint8Array | null, updates: Uint8Array[], refs: Ref[] = []): void {
  const workbook = read(server(base, updates));
  cases.push(JSON.stringify({ name, base: base ? b64(base) : null, updates: updates.map(b64), workbook, refs }));
}

function same(a: Y.Doc, b: Y.Doc, what: string): void {
  if (JSON.stringify(read(a)) !== JSON.stringify(read(b))) throw new Error(`${what} does not read as expected`);
}

// ---- The seed: one sheet of 1,000 rows and 26 columns (D6).

function seed(): Uint8Array {
  const client = new Client(1);
  createSheet(client, "s1", "Sheet1", series("r", 1000), series("c", 26));
  return state(client);
}

const SEED = seed();
writeFileSync(join(here, "sheet-seed.v1.bin"), SEED);
emit("seed", null, [SEED]);

{
  // Two clients open the empty sheet, both send the seed, and each writes a cell.
  const a = new Client(A, [SEED]);
  const b = new Client(B, [SEED]);
  setCells(a, "s1", { "r1:c1": 1 });
  setCells(b, "s1", { "r1:c2": "b" });
  emit("two clients seeding", null, [SEED, SEED, ...a.drain(), ...b.drain()]);
}

// ---- A small imported budget, the base of the edit sequences.

const BUDGET_SUM = "=SUM(`r2,c2:r3,c2`)";

function budget(): Client {
  const client = new Client(SERVER);
  createSheet(client, "s1", "Budget", series("r", 6), series("c", 4));
  client.act(() => client.styles.set("st1", { bold: true }));
  setCells(client, "s1", {
    "r1:c1": "Item",
    "r1:c2": "Cost",
    "r2:c1": "Pens",
    "r2:c2": 2.5,
    "r3:c1": "Paper",
    "r3:c2": 4,
    "r4:c2": BUDGET_SUM,
    "r5:c1": true,
  });
  setEntries(client, "s1", "cellStyles", [["r1:c1", "st1"], ["r3:c2", "st1"]]);
  setEntries(client, "s1", "rowProps", [["r3", { size: 30 }]]);
  return client;
}

const BUDGET = state(budget());
const sumRef = (bottom: number): Ref => ({ sheet: 0, formula: BUDGET_SUM, resolved: { top: 2, left: 2, bottom, right: 2 } });

/** One action, then undo; the same, then redo. */
function undoRedo(name: string, action: (client: Client) => void, undone: Ref[], redone: Ref[]): void {
  const once = new Client(A, [BUDGET]);
  action(once);
  once.undo();
  const undo = once.drain();
  same(server(BUDGET, undo), server(BUDGET, []), `${name} undone`);
  emit(`${name} undone`, BUDGET, undo, undone);

  const twice = new Client(A, [BUDGET]);
  action(twice);
  const done = read(twice.doc);
  twice.undo();
  twice.redo();
  if (JSON.stringify(read(twice.doc)) !== JSON.stringify(done)) throw new Error(`${name} redone differs`);
  emit(`${name} redone`, BUDGET, twice.drain(), redone);
}

undoRedo("row delete", (c) => deleteAxis(c, "s1", "rows", ["r3"]), [sumRef(3)], [sumRef(2)]);
undoRedo("row insert", (c) => insertAxis(c, "s1", "rows", "r3", ["n1"]), [sumRef(3)], [sumRef(4)]);
undoRedo("column delete", (c) => deleteAxis(c, "s1", "cols", ["c1"]), [sumRef(3)], [
  { sheet: 0, formula: BUDGET_SUM, resolved: { top: 2, left: 1, bottom: 3, right: 1 } },
]);
undoRedo(
  "paste",
  (c) => paste(c, "s1", { "r2:c2": 7, "r3:c2": "n/a", "r5:c3": "pasted", "r6:c3": "=`r2,c2`" }, { "r2:c2": "st1", "r5:c3": "st1" }),
  [],
  [],
);

{
  const a = new Client(A, [BUDGET]);
  const b = new Client(B, [BUDGET]);
  setCells(a, "s1", { "r2:c2": 10 });
  setCells(b, "s1", { "r2:c2": 20 });
  const fromA = a.drain();
  const fromB = b.drain();
  same(server(BUDGET, [...fromA, ...fromB]), server(BUDGET, [...fromB, ...fromA]), "two writers");
  emit("two clients write one cell", BUDGET, [...fromA, ...fromB]);
  emit("two clients write one cell, the other order", BUDGET, [...fromB, ...fromA]);
}

{
  const a = new Client(A, [BUDGET]);
  const b = new Client(B, [BUDGET]);
  setEntries(a, "s1", "cells", [["r2:c1", undefined]]);
  setCells(b, "s1", { "r2:c1": "Ink" });
  const fromA = a.drain();
  const fromB = b.drain();
  same(server(BUDGET, [...fromA, ...fromB]), server(BUDGET, [...fromB, ...fromA]), "clear against write");
  emit("a clear against a write", BUDGET, [...fromA, ...fromB]);
  emit("a write against a clear", BUDGET, [...fromB, ...fromA]);
}

/** A writes, B (having seen it) clears or writes again, A undoes its own write. */
function undoAfter(name: string, then: (client: Client) => void): void {
  const a = new Client(A, [BUDGET]);
  const b = new Client(B, [BUDGET]);
  setCells(a, "s1", { "r2:c2": 9 });
  const first = a.drain();
  b.receive(first);
  then(b);
  const second = b.drain();
  a.receive(second);
  a.undo();
  emit(name, BUDGET, [...first, ...second, ...a.drain()]);
}

undoAfter("undo of a write that another cleared", (b) => setEntries(b, "s1", "cells", [["r2:c2", undefined]]));
undoAfter("undo keeps a newer value of another", (b) => setCells(b, "s1", { "r2:c2": 7 }));

// ---- A sheet deleted and restored by undo while another person writes in it offline.

function twoSheets(): Uint8Array {
  const client = budget();
  createSheet(client, "s2", "Notes", series("r", 5), series("c", 3));
  setCells(client, "s2", { "r1:c1": "kept", "r2:c2": 3 });
  setEntries(client, "s2", "colProps", [["c2", { size: 120 }]]);
  setMerge(client, "s2", "r3:c1", "r3:c2");
  return state(client);
}

{
  const base = twoSheets();
  const a = new Client(A, [base]);
  const b = new Client(B, [base]);
  deleteSheet(a, "s2");
  const removed = a.drain();
  setCells(b, "s2", { "r4:c1": "offline" });
  const offline = b.drain();
  a.undo();
  const restored = a.drain();
  emit("a sheet restored after an offline write", base, [...removed, ...offline, ...restored]);
  emit("an offline write after a sheet is restored", base, [...removed, ...restored, ...offline]);
  emit("a sheet deleted while another writes in it", base, [...removed, ...offline]);
}

// ---- 5,000 rows inserted inside a full batch while another person inserts there.

{
  const client = new Client(SERVER);
  createSheet(client, "s1", "Big", series("r", 1000), series("c", 2));
  setCells(client, "s1", { "r400:c1": "before", "r600:c1": "after", "r600:c2": "=`r600,c1`" });
  const base = state(client);
  const a = new Client(A, [base]);
  const b = new Client(B, [base]);
  insertAxis(a, "s1", "rows", "r501", series("n", 5000));
  insertAxis(b, "s1", "rows", "r501", ["m1"]);
  setCells(b, "s1", { "m1:c1": "b" });
  const fromA = a.drain();
  const fromB = b.drain();
  same(server(base, [...fromA, ...fromB]), server(base, [...fromB, ...fromA]), "the large insert");
  emit("5,000 rows inserted while another inserts there", base, [...fromA, ...fromB]);
}

// ---- A row inserted inside a range while the range's last row is deleted.

{
  const range = "=SUM(`r2,c1:r5,c1`)";
  const client = new Client(SERVER);
  createSheet(client, "s1", "Sum", series("r", 6), series("c", 2));
  setCells(client, "s1", { "r1:c2": range, "r2:c1": 1, "r3:c1": 2, "r4:c1": 3, "r5:c1": 4 });
  const base = state(client);
  const a = new Client(A, [base]);
  const b = new Client(B, [base]);
  insertAxis(a, "s1", "rows", "r4", ["n1"]);
  setCells(a, "s1", { "n1:c1": 10 });
  deleteAxis(b, "s1", "rows", ["r5"]);
  const fromA = a.drain();
  const fromB = b.drain();
  same(server(base, [...fromA, ...fromB]), server(base, [...fromB, ...fromA]), "insert against delete");
  const refs = [{ sheet: 0, formula: range, resolved: { top: 2, left: 1, bottom: 5, right: 1 } }];
  emit("an insert in a range against a delete of its last row", base, [...fromA, ...fromB], refs);
  emit("a delete of a range's last row against an insert in it", base, [...fromB, ...fromA], refs);
}

// ---- Every kind of content the schema holds.

{
  const client = new Client(SERVER);
  createSheet(client, "s1", "Main", series("r", 8), series("c", 6));
  createSheet(client, "s2", "Données (hidden)", series("r", 5), series("c", 3));
  const base = state(client);
  const a = new Client(A, [base]);
  setSheetKey(a, "s2", "state", "hidden");
  setSheetKey(a, "s1", "state", "visible");
  setSheetKey(a, "s1", "color", "#1A2b3C");
  setSheetKey(a, "s1", "frozenRows", 1);
  setSheetKey(a, "s1", "frozenCols", 1000);
  a.act(() => {
    a.styles.set("full", {
      numFmt: "#,##0.00",
      bold: true,
      italic: true,
      underline: true,
      strike: true,
      wrap: true,
      size: 10.5,
      font: "Inter",
      color: "#112233",
      fill: "#AABBCC",
      align: "justify",
      vAlign: "bottom",
      border: {
        top: { style: "thin" },
        right: { style: "medium", color: "#000000" },
        bottom: { style: "double" },
        left: { style: "dashed" },
      },
    });
    a.styles.set("plain", {});
    a.styles.set("edges", { border: { left: { style: "thick" }, bottom: { style: "dotted" } }, size: 409 });
  });
  setCells(a, "s1", {
    "r1:c1": -7,
    "r1:c2": 0.1,
    "r1:c3": 0.5,
    "r1:c4": 3_000_000_000,
    "r1:c5": true,
    "r1:c6": false,
    "r2:c1": "'=not a formula",
    "r2:c2": "'",
    "r2:c3": "smile 😀",
    "r2:c4": "''quoted",
    "r2:c5": '="`"&"a""b"',
    "r2:c6": "=#N/A",
    "r3:c1": "=`#9,c1`+`$r1,$c1`+`s2!r1,#3`",
    "r3:c2": "=SUM(`,c1:,c1`)+SUM(`r1,:r2,`)+SUM(`s2!,c1:,$c2`)",
    "r3:c3": "=SUM({1,2;3,4})\n\t+#REF!",
    "r6:c3": { f: "=`r1,c1:r2,c1`*2", to: "r7:c3" },
  });
  setEntries(a, "s1", "cellStyles", [["r1:c1", "full"], ["r2:c1", "plain"], ["r8:c6", "edges"]]);
  setEntries(a, "s1", "rowProps", [["r2", { size: 2500, hidden: true, style: "full" }], ["r4", { style: "plain" }]]);
  setEntries(a, "s1", "colProps", [["c3", { size: 0.5 }], ["c4", {}], ["c5", { hidden: true }]]);
  setMerge(a, "s1", "r4:c1", "r5:c2");
  a.act(() => {
    a.names.set("tax_rate", "=0.11");
    a.names.set("s2/local", "=`r1,c1`");
    a.names.set("_x.y", "=`s1!r1,c1`");
    a.names.set("\\back", "=1");
    a.settings.set("locale", "id-ID");
    a.settings.set("timeZone", "Asia/Jakarta");
  });
  emit("every kind of content", base, a.drain());
}

// ---- The states that only the reading rules make sense of (R1 to R9).

{
  const client = new Client(SERVER);
  createSheet(client, "s1", "Data", series("r", 10), series("c", 8));
  client.act(() => client.styles.set("st1", { italic: true }));
  const base = state(client);
  const a = new Client(A, [base]);
  const long = `${"x".repeat(29)}😀`;
  createSheet(a, "s2", "data", series("r", 5), series("c", 5));
  createSheet(a, "s3", "Data (2)", series("r", 5), series("c", 5));
  createSheet(a, "s4", null, series("r", 5), series("c", 5));
  createSheet(a, "s5", "Sheet", series("r", 5), series("c", 5));
  createSheet(a, "s6", "Gone", series("r", 5), series("c", 5));
  createSheet(a, "s7", long, series("r", 5), series("c", 5));
  createSheet(a, "s8", long, series("r", 5), series("c", 5));
  // R2: s6 leaves `order`, `ghost` has no sheet. R1: s1 is in `order` twice.
  a.act(() => {
    a.order.delete(a.order.toArray().indexOf("s6"), 1);
    a.order.push(["ghost", "s1"]);
    a.names.set("s6/hidden_name", "=1");
    a.names.set("ghost/x", "=1");
    a.names.set("shown", "=1");
  });
  appendIds(a, "s1", "rows", ["r2"]);
  appendIds(a, "s1", "deletedRows", ["r3", "r3", "nowhere"]);
  appendIds(a, "s1", "deletedCols", ["c8"]);
  appendRaw(a, "s1", "cells", [
    ["r1:c1", "first"],
    ["r1:c1", "second"],
    ["r3:c1", "in a deleted row"],
    ["r1:c8", "in a deleted column"],
    ["zz:c1", "in no row"],
    ["r1:c3", "merge"],
    ["r2:c3", "under the merge"],
    ["r4:c1", { f: "=1", to: "r6:c1" }],
    ["r7:c3", { f: "=2", to: "r3:c3" }],
    ["r8:c2", { f: "=3", to: "r8:c4" }],
    ["r8:c4", 0],
    ["r2:c5", { f: "=4", to: "r2:c8" }],
    ["r4:c4", { f: "=5", to: "r4:c3" }],
    ["r2:c2", { f: "=6", to: "r2:c3" }],
    ["r6:c5", { f: "=7", to: "r8:c5" }],
    ["r7:c4", { f: "=8", to: "r7:c6" }],
  ]);
  appendRaw(a, "s1", "cellStyles", [["r2:c3", "st1"], ["r2:c2", "nope"], ["r3:c2", "st1"]]);
  appendRaw(a, "s1", "rowProps", [["r1", { style: "nope" }], ["r2", { size: 20, style: "nope" }], ["r3", { size: 30 }]]);
  appendRaw(a, "s1", "colProps", [["c1", { size: 10 }], ["c1", { size: 11 }], ["c8", { size: 12 }]]);
  setMerge(a, "s1", "r1:c3", "r2:c4");
  setMerge(a, "s1", "r2:c4", "r4:c5");
  setMerge(a, "s1", "r5:c1", "r5:c1");
  setMerge(a, "s1", "r6:c2", "r5:c2");
  setMerge(a, "s1", "r3:c1", "r5:c1");
  setMerge(a, "s1", "r9:c1", "r10:c8");
  setMerge(a, "s1", "r4:c6", "zz:c6");
  emit("reading rules", base, a.drain());
}

writeFileSync(WEB_CASES, `{"cases":[\n${cases.join(",\n")}\n]}\n`);
