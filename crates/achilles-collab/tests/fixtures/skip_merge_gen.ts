// Generates the merged-update fixtures read by crates/achilles-collab/tests/gap_and_order.rs.
//
// Run with bun from the repository root:
//
//   bun run crates/achilles-collab/tests/fixtures/skip_merge_gen.ts
//
// yjs is resolved from the web app's node_modules relative to this file (see
// loadYjs below), or from NODE_PATH when that is set, so no machine-specific
// path is written in this file.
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
import { pathToFileURL } from "node:url";

// Resolves yjs without a machine-specific path: first the copy in
// apps/web/node_modules relative to this file (fixtures -> tests ->
// achilles-collab -> crates -> repository root), then each NODE_PATH entry,
// then the bare specifier for a plain node_modules walk.
async function loadYjs(): Promise<typeof import("yjs")> {
  const candidates: string[] = [
    join(
      import.meta.dir,
      "../../../../apps/web/node_modules/yjs/dist/yjs.mjs",
    ),
    join(import.meta.dir, "../../../../apps/web/node_modules/yjs"),
  ];
  for (const entry of (process.env.NODE_PATH ?? "").split(":")) {
    if (entry) {
      candidates.push(join(entry, "yjs/dist/yjs.mjs"));
      candidates.push(join(entry, "yjs"));
    }
  }
  candidates.push("yjs");
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const specifier = candidate.startsWith("/")
        ? pathToFileURL(candidate).href
        : candidate;
      return (await import(specifier)) as typeof import("yjs");
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

const Y = await loadYjs();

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

const outDir = import.meta.dir;
const write = (name: string, bytes: Uint8Array) => {
  writeFileSync(join(outDir, name), bytes);
  console.log(`${name}: ${bytes.length} bytes`);
};

write("skip-merge-u1.bin", updates[0]);
write("skip-merge-u2.bin", updates[1]);
write("skip-merge-u3.bin", updates[2]);

// Transactions 1 and 3 merged: a Skip stands in for transaction 2's clocks.
const merged13 = Y.mergeUpdates([updates[0], updates[2]]);
const skips13 = skipCount(merged13);
console.log(`skip-merge-1-3: ${skips13} Skip struct(s)`);
if (skips13 !== 1) {
  throw new Error(`expected exactly 1 Skip in merge of 1 and 3, got ${skips13}`);
}
write("skip-merge-1-3.bin", merged13);
