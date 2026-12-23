// Random writing with undo and redo in paragraphs, as the editors write them to a shared document.
// This holds the patch of Yjs in `apps/web/patches`: without it the seeds named below fail.
import { expect, test } from 'bun:test';
import * as Y from 'yjs';

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

const paragraph = (value: string) => {
  const made = new Y.XmlElement('paragraph');
  made.insert(0, [new Y.XmlText(value)]);
  return made;
};
const bodyOf = (doc: Y.Doc) => doc.getXmlFragment('body');
const wordsAt = (doc: Y.Doc, at: number) => (bodyOf(doc).get(at) as Y.XmlElement).get(0) as Y.XmlText | undefined;
const read = (doc: Y.Doc) => bodyOf(doc).toArray().map((held) => (held as Y.XmlElement).toArray().join('')).join('|');

/** The document as somebody loads it from its encoded state. */
function copyOf(doc: Y.Doc, clientID?: number): Y.Doc {
  const copy = new Y.Doc();
  if (clientID !== undefined) copy.clientID = clientID;
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc), 'network');
  return copy;
}

function randomOf(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >> 8) % below;
  };
}
type Random = ReturnType<typeof randomOf>;

const WRITES = ['type', 'type', 'delete', 'replace', 'enter', 'join'] as const;

/** One act of writing, in one transaction. */
function write(doc: Y.Doc, random: Random, fresh: (count: number) => string): void {
  const body = bodyOf(doc);
  const kind = WRITES[random(WRITES.length)];
  if (body.length === 0) return;
  const at = random(body.length);
  const words = wordsAt(doc, at);
  if (!words) return;
  const place = random(words.length + 1);
  const count = Math.min(1 + random(4), words.length - place);
  doc.transact(() => {
    if (kind === 'type') words.insert(place, fresh(1 + random(3)));
    if (kind === 'delete' || kind === 'replace') words.delete(place, count);
    if (kind === 'replace') words.insert(place, fresh(1 + random(2)));
    if (kind === 'enter') {
      const rest = words.toString().slice(place);
      words.delete(place, rest.length);
      body.insert(at + 1, [paragraph(rest)]);
    }
    if (kind === 'join' && at + 1 < body.length) {
      words.insert(words.length, wordsAt(doc, at + 1)?.toString() ?? '');
      body.delete(at + 1, 1);
    }
  });
}

/** The documents of `people`, who begin with the same two paragraphs, and an undo manager for each. */
function open(people: number, random: Random) {
  const source = new Y.Doc();
  source.clientID = 2;
  bodyOf(source).insert(0, ['abcdef', 'ghijk'].map(paragraph));
  let next = 0;
  const fresh = (count: number) => Array.from({ length: count }, () => LETTERS[next++ % LETTERS.length]).join('');
  return Array.from({ length: people }, (_, i) => {
    const doc = copyOf(source, 7 + i);
    const manager = new Y.UndoManager(bodyOf(doc), { captureTimeout: 0 });
    return { doc, manager, write: () => write(doc, random, fresh) };
  });
}

/** What is wrong after 40 acts of one person, or `null`. */
function alone(seed: number): string | null {
  const random = randomOf(seed);
  const [{ doc, manager, write: act }] = open(1, random);
  // The text before each step that undo takes back, and after each that redo brings again.
  const before: string[] = [];
  let after: string[] = [];
  for (let i = 0; i < 40; i++) {
    const was = read(doc);
    const kind = random(10);
    let wanted: string | undefined;
    if (kind < 6) {
      const steps = manager.undoStack.length;
      act();
      if (manager.undoStack.length === steps) continue;
      before.push(was);
      after = [];
    } else if (kind < 9) {
      wanted = before.pop();
      if (wanted === undefined) continue;
      manager.undo();
      after.push(was);
    } else {
      wanted = after.pop();
      if (wanted === undefined) continue;
      manager.redo();
      before.push(was);
    }
    const now = read(doc);
    if (wanted !== undefined && now !== wanted) return `${seed}: another text`;
    if (read(copyOf(doc)) !== now) return `${seed}: others read another text`;
  }
  return null;
}

/** What is wrong after 60 acts of two people whose changes cross, or `null`. */
function together(seed: number): string | null {
  const random = randomOf(seed);
  const people = open(2, random);
  const [one, two] = people.map(({ doc }) => doc);
  const exchange = () => {
    const toTwo = Y.encodeStateAsUpdate(one, Y.encodeStateVector(two));
    const toOne = Y.encodeStateAsUpdate(two, Y.encodeStateVector(one));
    Y.applyUpdate(two, toTwo, 'network');
    Y.applyUpdate(one, toOne, 'network');
  };
  for (let i = 0; i < 60; i++) {
    if (random(3) === 0) exchange();
    const { manager, write: act } = people[random(2)];
    const kind = random(10);
    if (kind < 6) act();
    else if (kind < 9) manager.undo();
    else manager.redo();
  }
  exchange();
  return read(one) === read(two) ? null : `${seed}: two texts`;
}

const upTo = (count: number) => Array.from({ length: count }, (_, i) => i + 1);

test('undo and redo of one person give the earlier text, and everybody reads it', () => {
  // Without the patch 7, 53, 82, 123 and 147 give another text, and 27, 100, 143, 261 and 267 are read differently by others.
  const seeds = [...upTo(100), 123, 143, 147, 261, 267];
  expect(seeds.map(alone).filter(Boolean)).toEqual([]);
});

test('two people read the same text after undo and redo', () => {
  // Without the patch all but the first 40 end as two texts.
  const seeds = [...upTo(40), 157, 383, 1082, 1144, 1676, 2129, 2304, 2601, 2905, 3097, 4192];
  expect(seeds.map(together).filter(Boolean)).toEqual([]);
});
