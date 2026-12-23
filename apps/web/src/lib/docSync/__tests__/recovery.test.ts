import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { blocksToPm, buildRecovery, isSaved, mergeRecovery, touchedBlocks } from '../recovery';
import { SnapshotStore } from '../snapshot';
import type { DocSnapshot } from '../types';
import { addParagraph, append, fragmentOf, paragraph, pmLines, removeBlock, textAt } from './support/docs';

function makeDoc(lines: string[]): Y.Doc {
  const doc = new Y.Doc();
  fragmentOf(doc).push(lines.map(paragraph));
  return doc;
}

function captureUpdates(doc: Y.Doc, run: () => void): Uint8Array[] {
  const out: Uint8Array[] = [];
  const handler = (update: Uint8Array) => out.push(update.slice());
  doc.on('update', handler);
  try {
    run();
  } finally {
    doc.off('update', handler);
  }
  return out;
}

describe('blocksToPm', () => {
  test('converts elements, attributes, nested blocks, and ordered marks without the WASM codec', () => {
    const doc = new Y.Doc();
    const heading = new Y.XmlElement('heading');
    heading.setAttribute('level', 2);
    const hText = new Y.XmlText();
    hText.insert(0, 'Title', { italic: {}, bold: {}, link: { href: 'https://example.com', target: '_blank' } });
    heading.insert(0, [hText]);

    const list = new Y.XmlElement('bulletList');
    const item = new Y.XmlElement('listItem');
    item.insert(0, [paragraph('Item one')]);
    list.insert(0, [item]);

    fragmentOf(doc).push([heading, list]);
    const blocks = blocksToPm(fragmentOf(doc).toArray() as Y.XmlElement[]);
    expect(blocks).toEqual([
      {
        type: 'heading',
        attrs: { level: 2 },
        content: [
          {
            type: 'text',
            text: 'Title',
            marks: [
              { type: 'link', attrs: { href: 'https://example.com', target: '_blank' } },
              { type: 'bold' },
              { type: 'italic' },
            ],
          },
        ],
      },
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Item one' }] }],
          },
        ],
      },
    ]);
  });

  test('omits false/null marks and converts embedded inline elements', () => {
    const doc = new Y.Doc();
    const p = new Y.XmlElement('paragraph');
    const t = new Y.XmlText();
    t.insert(0, 'Hi ');
    const br = new Y.XmlElement('hardBreak');
    t.insertEmbed(3, br);
    t.insert(4, 'there', { bold: false, code: true });
    p.insert(0, [t]);
    fragmentOf(doc).push([p]);

    const [node] = blocksToPm([p]);
    expect(node).toEqual({
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Hi ' },
        { type: 'hardBreak' },
        { type: 'text', text: 'there', marks: [{ type: 'code' }] },
      ],
    });
  });
});

describe('isSaved', () => {
  test('reports inserts and deletes separately against the fresh doc', () => {
    const oldDoc = makeDoc(['one', 'two']);
    const base = Y.encodeStateAsUpdate(oldDoc);

    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, base);

    const [insertUpdate] = captureUpdates(oldDoc, () => append(oldDoc, 0, '!'));
    expect(isSaved(insertUpdate, fresh)).toEqual({ inserts: false, deletes: true });
    Y.applyUpdate(fresh, insertUpdate);
    expect(isSaved(insertUpdate, fresh)).toEqual({ inserts: true, deletes: true });

    const [deleteUpdate] = captureUpdates(oldDoc, () => {
      oldDoc.transact(() => textAt(oldDoc, 1).delete(0, 2));
    });
    expect(isSaved(deleteUpdate, fresh)).toEqual({ inserts: true, deletes: false });
    Y.applyUpdate(fresh, deleteUpdate);
    expect(isSaved(deleteUpdate, fresh)).toEqual({ inserts: true, deletes: true });
  });

  test('handles combined insert and delete updates', () => {
    const oldDoc = makeDoc(['alpha', 'beta']);
    const base = Y.encodeStateAsUpdate(oldDoc);
    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, base);

    const [both] = captureUpdates(oldDoc, () => {
      oldDoc.transact(() => {
        textAt(oldDoc, 0).delete(0, 1);
        textAt(oldDoc, 0).insert(0, 'A');
      });
    });
    expect(isSaved(both, fresh)).toEqual({ inserts: false, deletes: false });
    Y.applyUpdate(fresh, both);
    expect(isSaved(both, fresh)).toEqual({ inserts: true, deletes: true });
  });
});

describe('touchedBlocks, buildRecovery, and mergeRecovery', () => {
  test('returns live blocks once each in document order and skips deleted blocks', () => {
    const doc = makeDoc(['first', 'second', 'third']);
    const updates = captureUpdates(doc, () => {
      append(doc, 2, '!');
      append(doc, 0, '?');
      append(doc, 2, '!');
      addParagraph(doc, 'gone');
      removeBlock(doc, 3);
    });
    const blocks = touchedBlocks(doc, updates);
    expect(pmLines(blocksToPm(blocks))).toEqual(['first?', 'third!!']);
  });

  test('buildRecovery treats all updates as missing when freshDoc is null', () => {
    const doc = makeDoc(['a', 'b']);
    const updates = captureUpdates(doc, () => {
      append(doc, 0, '1');
      doc.transact(() => textAt(doc, 1).delete(0, 1));
    });
    const recovery = buildRecovery(doc, updates, null);
    expect(recovery).not.toBeNull();
    expect(pmLines(recovery!.blocks)).toEqual(['a1', '']);
    expect(recovery!.deletionsLost).toBe(true);
  });

  test('mergeRecovery appends blocks and preserves deletionsLost', () => {
    const a = { blocks: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }], deletionsLost: false };
    const b = { blocks: [{ type: 'paragraph', content: [{ type: 'text', text: 'two' }] }], deletionsLost: true };
    expect(mergeRecovery(null, a)).toBe(a);
    expect(mergeRecovery(a, null)).toBe(a);
    expect(mergeRecovery(a, b)).toEqual({ blocks: [...a.blocks, ...b.blocks], deletionsLost: true });
  });
});

describe('SnapshotStore', () => {
  const initial: DocSnapshot = {
    phase: 'loading',
    doc: null,
    generation: null,
    role: null,
    editable: false,
    online: true,
    unsent: 0,
    notice: null,
    recovery: null,
  };

  test('keeps snapshot identity when unchanged and isolates throwing subscribers', () => {
    const store = new SnapshotStore(initial);
    let calls = 0;
    store.subscribe(() => {
      throw new Error('subscriber failed');
    });
    store.subscribe(() => {
      calls += 1;
    });

    store.update({ ...initial });
    expect(store.get()).toBe(initial);
    expect(calls).toBe(0);

    const next = { ...initial, phase: 'live' as const };
    store.update(next);
    expect(store.get()).not.toBe(initial);
    expect(store.get().phase).toBe('live');
    expect(calls).toBe(1);
  });
});
