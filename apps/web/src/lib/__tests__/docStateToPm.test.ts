import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { PmNode, YAny, YNode } from '../docCodec';
import { docStateToPm } from '../docStateToPm';
import cases from './fixtures/doc-y-cases.json';

type Parent = Y.XmlFragment;

/** Writes the codec's neutral tree as the Yjs shapes it stands for. */
function write(parent: Parent, nodes: YNode[]): void {
  for (const node of nodes) {
    if (node.kind === 'element') {
      const element = new Y.XmlElement(node.name);
      parent.insert(parent.length, [element]);
      for (const [key, value] of Object.entries(node.attrs ?? {})) element.setAttribute(key, value as string);
      write(element, node.children ?? []);
      continue;
    }
    const text = new Y.XmlText();
    parent.insert(parent.length, [text]);
    if (node.kind === 'embed') text.insertEmbed(0, { embedded: true });
    else for (const run of node.runs) text.insert(text.length, run.text, run.format);
  }
}

function stateOf(build: (root: Y.XmlFragment) => void): Uint8Array {
  const doc = new Y.Doc();
  doc.transact(() => build(doc.getXmlFragment('default')));
  return Y.encodeStateAsUpdate(doc);
}

const convert = (nodes: YNode[]) => docStateToPm(stateOf((root) => write(root, nodes)));

const el = (name: string, children: YNode[] = [], attrs: Record<string, YAny> = {}): YNode => ({ kind: 'element', name, attrs, children });
const text = (value: string, format: Record<string, YAny> = {}): YNode => ({ kind: 'text', runs: [{ text: value, format }] });
const para = (value: string) => el('paragraph', [text(value)]);
const item = (...children: YNode[]) => el('listItem', children);

const BLOB = '/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90';
const PERSON = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90';

function all(node: PmNode): PmNode[] {
  return [node, ...(node.content ?? []).flatMap(all)];
}

describe('docStateToPm', () => {
  test('keeps every node and mark kind', async () => {
    const row = (cellName: string) => el('tableRow', [el(cellName, [para(cellName)], { colspan: 1, rowspan: 1 })]);
    const marks = ['bold', 'italic', 'strike', 'underline', 'code'];
    const doc = await convert([
      el('heading', [text('Title')], { level: 2 }),
      el('paragraph', [
        ...marks.map((mark) => text(mark, { [mark]: {} })),
        text('link', { link: { href: 'https://example.com/plan' } }),
        el('hardBreak'),
        el('mention', [], { id: PERSON, label: 'Maya Patel', mentionSuggestionChar: '@' }),
      ]),
      el('blockquote', [para('quoted')]),
      el('bulletList', [item(para('one'))]),
      el('orderedList', [item(para('first'))], { start: 3 }),
      el('taskList', [el('taskItem', [para('done')], { checked: true })]),
      el('codeBlock', [text('let a = 1;')], { language: 'rust' }),
      el('horizontalRule'),
      el('table', [row('tableHeader'), row('tableCell')]),
      el('image', [], { src: BLOB, alt: 'Site plan' }),
    ]);
    const types = new Set(all(doc).map((node) => node.type));
    expect([...types].sort()).toEqual(
      ['blockquote', 'bulletList', 'codeBlock', 'doc', 'hardBreak', 'heading', 'horizontalRule', 'image', 'listItem',
        'mention', 'orderedList', 'paragraph', 'table', 'tableCell', 'tableHeader', 'tableRow', 'taskItem', 'taskList', 'text'],
    );
    const kept = new Set(all(doc).flatMap((node) => node.marks?.map((mark) => mark.type) ?? []));
    expect([...kept].sort()).toEqual([...marks, 'link'].sort());
    expect(all(doc).find((node) => node.type === 'image')?.attrs?.src).toBe(BLOB);
    expect(all(doc).find((node) => node.type === 'orderedList')?.attrs?.start).toBe(3);
    expect(all(doc).find((node) => node.type === 'taskItem')?.attrs?.checked).toBe(true);
  });

  test('a javascript link and an image from elsewhere do not come through', async () => {
    const doc = await convert([
      el('paragraph', [text('Click', { link: { href: 'javascript:alert(1)' } })]),
      el('image', [], { src: 'https://evil.example/pixel.png' }),
      el('image', [], { src: 'data:image/png;base64,AAAA' }),
    ]);
    const json = JSON.stringify(doc);
    expect(json).not.toContain('javascript:');
    expect(json).not.toContain('evil.example');
    expect(json).not.toContain('data:image');
    expect(json).toContain('Click');
  });

  test('a list and a table that a merge broke still convert', async () => {
    const doc = await convert([
      el('bulletList', [item(el('bulletList', [item(para('nested'))]))]),
      el('table', [
        el('tableRow', [el('tableCell', [para('a')], { colspan: 3, rowspan: 4 })]),
        el('tableRow', []),
        el('tableRow', [el('tableCell', [para('b')]), el('tableCell', [para('c')])]),
      ]),
      el('table', []),
      para('still here'),
    ]);
    expect(JSON.stringify(doc)).toContain('still here');
  });

  const projected = cases.cases.filter((c) => 'pm' in c.expect);
  test('the shared cases are there', () => expect(projected.length).toBeGreaterThan(0));
  test.each(projected.map((c) => [c.name, c] as const))('shared case: %s', async (_name, c) => {
    const doc = await convert(c.input as unknown as YNode[]);
    expect(doc).toEqual((c.expect as unknown as { pm: PmNode }).pm);
  });

  test('a document nobody wrote to is one empty paragraph', async () => {
    expect(await docStateToPm(Uint8Array.from([0, 0]))).toEqual({ type: 'doc', content: [{ type: 'paragraph' }] });
  });

  test('bytes that do not decode, or lack what they build on, throw', async () => {
    const doc = new Y.Doc();
    const root = doc.getXmlFragment('default');
    write(root, [para('first')]);
    const since = Y.encodeStateVector(doc);
    write(root, [para('second')]);
    for (const bytes of [[255, 255, 255], [], [1, 5, 9], [...Y.encodeStateAsUpdate(doc, since)]]) {
      await expect(docStateToPm(Uint8Array.from(bytes))).rejects.toThrow();
    }
  });

  test.each([
    ['a map among the blocks', (root: Y.XmlFragment) => root.insert(0, [new Y.Map() as unknown as Y.XmlElement])],
    ['a shared type as an attribute', (root: Y.XmlFragment) => {
      const paragraph = new Y.XmlElement('paragraph');
      root.insert(0, [paragraph]);
      paragraph.setAttribute('x', new Y.Map() as unknown as string);
    }],
    ['text with attributes of its own', (root: Y.XmlFragment) => {
      const run = new Y.XmlText();
      root.insert(0, [run]);
      run.setAttribute('x', '1');
    }],
  ])('a shape the server does not read throws: %s', async (_name, build) => {
    await expect(docStateToPm(stateOf(build))).rejects.toThrow();
  });

  test('nesting of 64 converts and one deeper throws', async () => {
    const quoted = (levels: number): YNode => (levels === 0 ? para('deep') : el('blockquote', [quoted(levels - 1)]));
    // `quoted(n)` puts its text at depth n + 2: the block quotes, the paragraph, the text.
    await expect(convert([quoted(62)])).resolves.toMatchObject({ type: 'doc' });
    await expect(convert([quoted(63)])).rejects.toThrow('too deep');
  });

  test('converts a document of 5,000 paragraphs', async () => {
    const state = stateOf((root) => write(root, Array.from({ length: 5000 }, (_, i) => para(`Paragraph ${i}`))));
    const started = performance.now();
    const doc = await docStateToPm(state);
    console.info(`5,000 paragraphs converted in ${Math.round(performance.now() - started)} ms`);
    expect(doc.content?.length).toBe(5000);
  });
});
