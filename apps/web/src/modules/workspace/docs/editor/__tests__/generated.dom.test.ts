// Two editors on two documents doing random things, with their updates crossing late. Lost letters
// in overlapping structural changes are a known limit and not looked for here; that both documents
// end equal, valid and shown as they are is.
import type { Editor } from '@tiptap/core';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import { loadDocCodec, type DocCodec, type PmNode } from '../../../../../lib/docCodec';
import { docStateToPm } from '../../../../../lib/docStateToPm';
import { seeded, type Random } from '../../../../../lib/docSync/__tests__/support/randomEdits';
import { SERVER_ORIGIN } from '../../../../../lib/docSync/types';
import { detachDom } from '../../../../../test/dom';
import { ATTRIBUTE_RULES } from '../attributeRules';
import { createDocEditor } from '../docEditor';
import { block, loaded, openDom, p, text } from './helpers';
import { acts, pick } from './randomActs';

const RUNS = 60;
const STEPS = 60;

const TYPED = ['a', 'b', ' ', ' ', '# ', '- ', '1. ', '> ', '[ ] ', '``` ', '**c** ', '`d` ', 'www.e.com ', '---', '~~f~~'];
const ACTS = acts(
  (random) => pick(random, TYPED),
  (random) => pick(random, ['g', 'h\ni', 'j\n\n\nk']),
);

let codec: DocCodec;
beforeAll(async () => {
  openDom();
  codec = await loadDocCodec();
});
afterAll(detachDom);

function person(doc: Y.Doc) {
  const out: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== SERVER_ORIGIN) out.push(update);
  });
  const editor = createDocEditor({ doc, editable: true });
  // Undo groups changes by the clock otherwise, and a seed would not repeat.
  yUndoPluginKey.getState(editor.state)!.undoManager.captureTimeout = 0;
  return { doc, out, editor };
}

/** The JSON with what only repeats a default left out, and text joined where its marks agree. */
function plain(node: PmNode): PmNode {
  const attrs = (type: string, values: Record<string, unknown> = {}) =>
    Object.fromEntries(
      Object.entries(values)
        .filter(([name, value]) => value !== null && value !== ATTRIBUTE_RULES[type]?.[name]?.default)
        .sort(([a], [b]) => a.localeCompare(b)),
    );
  const content: PmNode[] = [];
  for (const child of (node.content ?? []).map(plain)) {
    const last = content.at(-1);
    if (child.type === 'text' && last?.type === 'text' && JSON.stringify(last.marks) === JSON.stringify(child.marks)) {
      content[content.length - 1] = { ...last, text: `${last.text}${child.text}` };
    } else content.push(child);
  }
  // The codec reads text with code as code alone, also when two people's marks left more on it.
  const code = (node.marks ?? []).filter((mark) => mark.type === 'code');
  const marks = (code.length > 0 ? code : (node.marks ?? []))
    .map((mark) => ({ type: mark.type, attrs: attrs(mark.type, mark.attrs) }))
    .sort((a, b) => a.type.localeCompare(b.type));
  return { type: node.type, attrs: attrs(node.type, node.attrs), content, marks, text: node.text ?? '' };
}

const stats: Record<string, number> = { queued: 0, readOnly: 0 };
afterAll(() => console.log(JSON.stringify(stats)));

const violations = (editor: Editor) => codec.validateDoc(editor.getJSON() as PmNode);

async function run(seed: number): Promise<void> {
  const random = seeded(seed);
  const source = loaded(
    p('Shared plan for the launch'),
    block('bulletList', [block('listItem', [p('First')]), block('listItem', [p('Second')])]),
    block('table', [
      block('tableRow', [block('tableCell', [p('a')]), block('tableCell', [p('b')])]),
      block('tableRow', [block('tableCell', [p('c')]), block('tableCell', [p('d')])]),
    ]),
    block('codeBlock', [text('let total = 0')], { language: 'ts' }),
    p('The end'),
  );
  const people = [0, 1].map((index) => {
    const doc = new Y.Doc();
    // Fixed ids, so that a seed does the same thing every time.
    doc.clientID = index + 1;
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(source), SERVER_ORIGIN);
    return person(doc);
  });
  const deliver = (from: number) => {
    const update = people[from].out.shift();
    if (update) Y.applyUpdate(people[1 - from].doc, update, SERVER_ORIGIN);
  };

  try {
    for (let step = 0; step < STEPS; step += 1) {
      const act = pick(random, ACTS);
      const { editor } = people[random(2)];
      const allowed = violations(editor).length === 0;
      act(random, editor);
      if (allowed) expect(violations(editor)).toEqual([]);
      // Mostly nothing arrives, then several at once, so both work on what the other has changed.
      for (let late = random(4) === 0 ? random(5) : 0; late > 0; late -= 1) deliver(random(2));
    }
    stats.queued = Math.max(stats.queued, ...people.map((one) => one.out.length));
    while (people.some((one) => one.out.length > 0)) {
      deliver(0);
      deliver(1);
    }

    const [a, b] = people.map((one) => one.doc.getXmlFragment('default').toString());
    expect(a).toBe(b);
    for (const { doc, editor } of people) {
      const shown = editor.getJSON() as PmNode;
      for (const found of JSON.stringify(shown).matchAll(/"type":"(\w+)"/g)) stats[found[1]] = (stats[found[1]] ?? 0) + 1;
      if (!editor.isEditable) stats.readOnly += 1;
      // Two people marking the same text at once can leave code beside another mark. Nobody may
      // repair text they did not touch, so only the merge is let off, never a change of a person.
      expect(violations(editor).filter((found) => found.kind.type !== 'mark_excluded')).toEqual([]);
      expect(plain(await docStateToPm(Y.encodeStateAsUpdate(doc)))).toEqual(plain(shown));
    }
  } finally {
    for (const one of people) one.editor.destroy();
  }
}

describe('two editors doing random things', () => {
  test.each(Array.from({ length: RUNS }, (_, index) => index + 1))('end equal and valid (seed %d)', async (seed) => {
    await run(seed);
  });
});
