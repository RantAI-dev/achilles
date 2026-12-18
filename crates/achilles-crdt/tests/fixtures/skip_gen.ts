// Generates the Skip-block fixtures read by crates/achilles-crdt/tests/wire.rs.
//
// Run with bun from the repository root:
//
//   bun run crates/achilles-crdt/tests/fixtures/skip_gen.ts
//
// yjs is resolved from the web app's node_modules relative to this file (see
// loadYjs below), or from NODE_PATH when that is set, so no machine-specific
// path is written in this file.
//
// Outputs (next to this file):
//   skip-merge-1-3.bin    Y.mergeUpdates of transactions 1 and 3 (Skip for 2)
//   skip-merge-1-3-5.bin  Y.mergeUpdates of transactions 1, 3 and 5 (Skips for 2 and 4)
//
// There is no skip-pending.bin: encodeStateAsUpdate on a document holding
// pending structs (transaction 3 applied, transaction 2 missing) writes the
// same Skip for the missing transaction and the same struct sequence as
// mergeUpdates of the carried transactions, so its bytes were identical to
// skip-merge-1-3.bin and a second fixture would cover no new decoder path.
//
// The generator asserts, with the small walker below, that the expected number of
// Skip structs (info ref 10) is present in each merged update.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Resolves yjs without a machine-specific path: first the copy in
// apps/web/node_modules relative to this file (fixtures -> tests ->
// achilles-crdt -> crates -> repository root), then each NODE_PATH entry,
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

// --- minimal v1 update walker: counts Skip structs, checks the bytes fully parse ---

class Walker {
  pos = 0;
  constructor(private bytes: Uint8Array) {}
  u8(): number {
    const b = this.bytes[this.pos++];
    if (b === undefined) throw new Error("walker: truncated");
    return b;
  }
  varUint(): number {
    let num = 0;
    let shift = 0;
    for (;;) {
      const byte = this.u8();
      num |= (byte & 0x7f) << shift;
      if (byte < 0x80) return num;
      shift += 7;
    }
  }
  str(): void {
    const len = this.varUint();
    this.pos += len;
    if (this.pos > this.bytes.length) throw new Error("walker: truncated string");
  }
  id(): void {
    this.varUint();
    this.varUint();
  }
  any(): void {
    const tag = this.u8();
    switch (tag) {
      case 127: // undefined
      case 126: // null
      case 120: // true
      case 121: // false
        break;
      case 125: // int (signed varint: same byte shape as unsigned here)
        this.varUint();
        break;
      case 124: // float32
        this.pos += 4;
        break;
      case 123: // float64
      case 122: // bigint
        this.pos += 8;
        break;
      case 119: // string
        this.str();
        break;
      case 116: { // buffer
        const len = this.varUint();
        this.pos += len;
        break;
      }
      case 117: { // array
        const len = this.varUint();
        for (let i = 0; i < len; i++) this.any();
        break;
      }
      case 118: { // map
        const len = this.varUint();
        for (let i = 0; i < len; i++) {
          this.str();
          this.any();
        }
        break;
      }
      default:
        throw new Error(`walker: bad any tag ${tag}`);
    }
  }
  skipStructs(): number[] {
    const skips: number[] = [];
    const numClients = this.varUint();
    for (let c = 0; c < numClients; c++) {
      const numStructs = this.varUint();
      this.varUint(); // client id
      this.varUint(); // clock
      for (let s = 0; s < numStructs; s++) {
        const info = this.u8();
        const ref = info & 0x0f;
        if (ref === 0 || ref === 10) {
          const len = this.varUint();
          if (ref === 10) skips.push(len);
          continue;
        }
        const hasOrigin = (info & 0x80) !== 0;
        const hasRight = (info & 0x40) !== 0;
        if (hasOrigin) this.id();
        if (hasRight) this.id();
        if (!hasOrigin && !hasRight) {
          const parentInfo = this.varUint();
          if (parentInfo === 1) this.str();
          else if (parentInfo === 0) this.id();
          else throw new Error(`walker: bad parent info ${parentInfo}`);
          if ((info & 0x20) !== 0) this.str();
        }
        switch (ref) {
          case 1: // Deleted
            this.varUint();
            break;
          case 4: // String
            this.str();
            break;
          case 6: // Format
            this.str();
            this.str();
            break;
          case 7: { // Type
            const tag = this.u8();
            if (tag === 3) this.str(); // XmlElement name
            break;
          }
          case 8: { // Any (Yjs writes element attributes as Any)
            const count = this.varUint();
            for (let i = 0; i < count; i++) this.any();
            break;
          }
          default:
            throw new Error(`walker: unsupported content ref ${ref}`);
        }
      }
    }
    const numDeleteClients = this.varUint();
    for (let c = 0; c < numDeleteClients; c++) {
      this.varUint();
      const ranges = this.varUint();
      for (let r = 0; r < ranges; r++) {
        this.varUint();
        this.varUint();
      }
    }
    if (this.pos !== this.bytes.length) {
      throw new Error(`walker: ${this.bytes.length - this.pos} trailing bytes`);
    }
    return skips;
  }
}

// --- build one doc in five transactions, capturing each update ---

const doc = new Y.Doc();
doc.clientID = 4242;
const fragment = doc.getXmlFragment("default");
const updates: Uint8Array[] = [];
doc.on("update", (update: Uint8Array) => updates.push(update));

let text!: Y.XmlText;
doc.transact(() => {
  // transaction 1
  const element = new Y.XmlElement("paragraph");
  element.setAttribute("id", "p1");
  fragment.insert(0, [element]);
  text = new Y.XmlText();
  element.insert(0, [text]);
  text.insert(0, "one");
});

const appends = ["two", "three", "four", "five"];
for (const chunk of appends) {
  doc.transact(() => text.insert(text.length, chunk)); // transactions 2..5
}

if (updates.length !== 5) {
  throw new Error(`expected 5 transaction updates, got ${updates.length}`);
}

const outDir = import.meta.dir;
const write = (name: string, bytes: Uint8Array) => {
  writeFileSync(join(outDir, name), bytes);
  console.log(`${name}: ${bytes.length} bytes`);
};

// (a) transactions 1 and 3 merged: a Skip stands in for transaction 2.
const merged13 = Y.mergeUpdates([updates[0], updates[2]]);
const skips13 = new Walker(merged13).skipStructs();
console.log(`skip-merge-1-3: skip lengths ${JSON.stringify(skips13)}`);
if (skips13.length !== 1) {
  throw new Error(`expected exactly 1 Skip in merge of 1 and 3, got ${skips13.length}`);
}
write("skip-merge-1-3.bin", merged13);

// (b) transactions 1, 3 and 5 merged: Skips stand in for 2 and 4.
const merged135 = Y.mergeUpdates([updates[0], updates[2], updates[4]]);
const skips135 = new Walker(merged135).skipStructs();
console.log(`skip-merge-1-3-5: skip lengths ${JSON.stringify(skips135)}`);
if (skips135.length !== 2) {
  throw new Error(`expected exactly 2 Skips in merge of 1, 3, 5, got ${skips135.length}`);
}
write("skip-merge-1-3-5.bin", merged135);

// No pending-structs fixture: encodeStateAsUpdate with transaction 3 held as
// pending (transaction 2 missing) writes the same Skip for transaction 2 and
// the same struct sequence as merged13 above, so its bytes were identical to
// skip-merge-1-3.bin. See the header for why that case is not written out.
