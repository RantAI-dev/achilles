// What the demo refuses in a changed block. `validateDoc` is stricter than the server's check of a
// live change, which takes fractional sizes and leaves the shape of lists and tables to repair, so
// the demo takes those too. Its size limits are those of `validateDoc`, half of the live ones.
import { beforeAll, describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { fragmentOf, paragraph } from '../../lib/docSync/__tests__/support/docs';
import { type DocCodec, loadDocCodec } from '../../lib/docCodec';
import { refusalIn } from '../docRules';

type Block = Y.XmlElement | Y.XmlText;

let codec: DocCodec;
beforeAll(async () => {
  codec = await loadDocCodec();
});

function element(name: string, children: Block[] = [], attrs: Record<string, unknown> = {}): Y.XmlElement {
  const made = new Y.XmlElement(name);
  for (const [key, value] of Object.entries(attrs)) made.setAttribute(key, value as string);
  made.insert(0, children);
  return made;
}

function text(words: string, format?: Record<string, object>): Y.XmlText {
  const made = new Y.XmlText();
  made.insert(0, words, format);
  return made;
}

/** The blocks as the demo sees them: inside a document, where Yjs lets them be read. */
function judged(...blocks: Block[]): string | null {
  const doc = new Y.Doc();
  fragmentOf(doc).push(blocks);
  return refusalIn(codec, fragmentOf(doc).toArray() as Block[]);
}

const nested = (depth: number): Y.XmlElement =>
  depth === 0 ? paragraph('Deep down') : element('blockquote', [nested(depth - 1)]);

const cell = () => element('tableCell', [paragraph('x')]);
const BLOB = '/v1/blobs/6f1d2c3b-4a59-4e68-8f70-123456789abc';
const image = (attrs: Record<string, unknown>) => element('image', [], attrs);

const REFUSED: [string, () => Block[]][] = [
  ['unknown_node', () => [element('marquee', [text('Sale')])]],
  ['unknown_mark', () => [element('paragraph', [text('Blinking', { blink: {} })])]],
  ['unknown_attr', () => [element('paragraph', [text('Click')], { onclick: 'alert()' })]],
  ['missing_attr', () => [image({ alt: 'A chart' })]],
  ['child_not_allowed', () => [element('paragraph', [paragraph('A paragraph inside one')])]],
  ['mark_not_allowed', () => [element('codeBlock', [text('let total = 0', { bold: {} })])]],
  ['too_deep', () => [nested(40)]],
  ['text_too_long', () => [paragraph('a'.repeat(65_537))]],
  ['bad_attr', () => [element('heading', [text('Ninth level')], { level: 9 })]],
  ['url_not_allowed', () => [element('paragraph', [text('here', { link: { href: 'javascript:alert(1)' } })])]],
  ['bad_blob_ref', () => [image({ src: 'https://example.com/chart.png' })]],
  ['table_too_large', () => [element('table', [element('tableRow', Array.from({ length: 51 }, cell))])]],
];

const wideCell = (attrs: Record<string, unknown>) =>
  element('table', [element('tableRow', [element('tableCell', [paragraph('x')], attrs)])]);

/** What `validateDoc` names and the server's check of a live change takes. */
const TAKEN: [string, () => Block[]][] = [
  ['an empty list (content_mismatch)', () => [element('bulletList')]],
  ['code that is also bold (mark_excluded)', () => [element('paragraph', [text('total', { code: {}, bold: {} })])]],
  ['a fractional image width (bad_attr)', () => [image({ src: BLOB, width: 640.5 })]],
  ['a fractional image height (bad_attr)', () => [image({ src: BLOB, height: 360.25 })]],
  ['a fractional column width (bad_attr)', () => [wideCell({ colwidth: [120.5] })]],
  ['a cell taller than its table (bad_attr)', () => [wideCell({ rowspan: 3 })]],
];

describe('what the demo refuses in a changed block', () => {
  test('takes ordinary blocks', () => {
    expect(judged(paragraph('Agenda'), element('heading', [text('Monday')], { level: 2 }))).toBeNull();
  });

  test.each(REFUSED)('refuses %s', (kind, blocks) => {
    expect(judged(...blocks())).toBe(kind);
  });

  test.each(TAKEN)('takes %s', (_, blocks) => {
    expect(judged(...blocks())).toBeNull();
  });

  test('refuses a bad block that stands next to good ones', () => {
    expect(judged(paragraph('Fine'), element('marquee'), paragraph('Also fine'))).toBe('unknown_node');
  });

  // `too_many_nodes` cannot be named here: the codec refuses to read that much JSON before it counts.
  test('refuses a block too large for the codec to read', () => {
    const breaks = Array.from({ length: 100_001 }, () => element('hardBreak'));
    expect(judged(element('paragraph', breaks))).not.toBeNull();
  });

  test('refuses XML that is no document tree', () => {
    const picture = new Y.XmlText();
    picture.insertEmbed(0, { image: 'chart' });
    expect(judged(element('paragraph', [picture]))).not.toBeNull();
  });
});
