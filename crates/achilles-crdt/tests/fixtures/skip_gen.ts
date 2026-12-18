// Generates the Skip-block fixtures read by crates/achilles-crdt/tests/wire.rs.
//
// Run with bun, with yjs resolved from the web app's node_modules via NODE_PATH:
//
//   NODE_PATH=/home/sulthannauval/.t3/worktrees/achilles/t3-ffd0211c-6cff9c9011499963/apps/web/node_modules \
//     bun run crates/achilles-crdt/tests/fixtures/skip_gen.ts
//
// Outputs (next to this file):
//   skip-merge-1-3.bin    Y.mergeUpdates of transactions 1 and 3 (Skip for 2)
//   skip-merge-1-3-5.bin  Y.mergeUpdates of transactions 1, 3 and 5 (Skips for 2 and 4)
//   skip-pending.bin      encodeStateAsUpdate of a doc holding pending structs,
//                         written only if Yjs emits a Skip there (see run log)
//
// The generator asserts, with the small walker below, that the expected number of
// Skip structs (info ref 10) is present in each merged update.

import * as Y from "yjs";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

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

// (c) a doc that integrated transaction 1 and holds transaction 3 as pending
// structs (transaction 2 missing); encodeStateAsUpdate merges pendingStructs.
// Report whether a Skip is written for the missing transaction 2.
const pendingDoc = new Y.Doc();
Y.applyUpdate(pendingDoc, updates[0]);
Y.applyUpdate(pendingDoc, updates[2]);
const pendingEncoded = Y.encodeStateAsUpdate(pendingDoc);
const pendingSkips = new Walker(pendingEncoded).skipStructs();
console.log(
  `skip-pending: encodeStateAsUpdate with pending structs wrote ` +
    (pendingSkips.length > 0
      ? `Skip(s) ${JSON.stringify(pendingSkips)}`
      : "no Skip struct"),
);
if (pendingSkips.length > 0) {
  write("skip-pending.bin", pendingEncoded);
}
