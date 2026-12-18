// Generates the merged-update fixtures read by crates/achilles-collab/tests/gap_and_order.rs.
//
// Run from the repository root:
//
//   NODE_PATH=apps/web/node_modules bun crates/achilles-collab/tests/fixtures/skip_merge_gen.ts
//
// Outputs (next to this file):
//   skip-merge-u1.bin    transaction 1: paragraph "first"
//   skip-merge-u2.bin    transaction 2: paragraph "second"
//   skip-merge-u3.bin    transaction 3: paragraph "third"
//   skip-merge-1-3.bin   Y.mergeUpdates of transactions 1 and 3 (Skip for 2)
//
// The document uses the Docs shape: a "default" XML fragment of paragraph
// elements holding one XmlText, one paragraph per transaction, as in
// crates/achilles-docs/tests/fixtures/gen.ts (the internal-gap fixture).
//
// The generator asserts, via Y.decodeUpdate, that the merged update carries
// exactly one Skip struct and that the individual updates carry none.

import { writeFileSync } from "node:fs";
import { join } from "node:path";

import * as Y from "yjs";

const ROOT = "default";

function skipCount(update: Uint8Array): number {
  return Y.decodeUpdate(update).structs.filter(
    (s) => s.constructor.name === "Skip",
  ).length;
}

// --- build one Docs document in three transactions, capturing each update ---

const doc = new Y.Doc();
doc.clientID = 455;
const fragment = doc.getXmlFragment(ROOT);
const updates: Uint8Array[] = [];
doc.on("update", (update: Uint8Array) => updates.push(update));

for (const word of ["first", "second", "third"]) {
  doc.transact(() => {
    const element = new Y.XmlElement("paragraph");
    fragment.insert(fragment.length, [element]);
    const text = new Y.XmlText();
    element.insert(0, [text]);
    text.insert(0, word);
  });
}

if (updates.length !== 3) {
  throw new Error(`expected 3 transaction updates, got ${updates.length}`);
}
for (const [index, update] of updates.entries()) {
  const skips = skipCount(update);
  if (skips !== 0) {
    throw new Error(`transaction ${index + 1} unexpectedly carries ${skips} Skip(s)`);
  }
}

writeFileSync(join(import.meta.dir, "skip-merge-u1.bin"), updates[0]);
console.log(`skip-merge-u1.bin: ${updates[0].length} bytes`);
writeFileSync(join(import.meta.dir, "skip-merge-u2.bin"), updates[1]);
console.log(`skip-merge-u2.bin: ${updates[1].length} bytes`);
writeFileSync(join(import.meta.dir, "skip-merge-u3.bin"), updates[2]);
console.log(`skip-merge-u3.bin: ${updates[2].length} bytes`);

// Transactions 1 and 3 merged: a Skip stands in for transaction 2's clocks.
const merged13 = Y.mergeUpdates([updates[0], updates[2]]);
const skips13 = skipCount(merged13);
console.log(`skip-merge-1-3: ${skips13} Skip struct(s)`);
if (skips13 !== 1) {
  throw new Error(`expected exactly 1 Skip in merge of 1 and 3, got ${skips13}`);
}
writeFileSync(join(import.meta.dir, "skip-merge-1-3.bin"), merged13);
console.log(`skip-merge-1-3.bin: ${merged13.length} bytes`);
