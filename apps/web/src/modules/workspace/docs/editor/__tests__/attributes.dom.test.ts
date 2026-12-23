// Links, plain paste, and the repair of what a local change may not hold.
import type { Editor } from '@tiptap/core';
import { Fragment, Slice } from '@tiptap/pm/model';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type * as Y from 'yjs';
import { loadDocCodec, type PmNode } from '../../../../../lib/docCodec';
import { detachDom } from '../../../../../test/dom';
import { createDocEditor } from '../docEditor';
import { pastedLines } from '../plainPaste';
import { block, caret, cell, loaded, openDom, p, pasteText, row, shared, text, type, unchanged, written } from './helpers';

const editors: Editor[] = [];
const open = (...blocks: PmNode[]) => {
  const doc = loaded(...(blocks.length > 0 ? blocks : [p()]));
  const editor = createDocEditor({ doc, editable: true });
  editors.push(editor);
  return { doc, editor };
};

beforeAll(openDom);
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  document.body.innerHTML = '';
});
afterAll(detachDom);

const UUID = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90';
const violations = async (editor: Editor) => (await loadDocCodec()).validateDoc(editor.getJSON());
const json = (editor: Editor) => JSON.stringify(editor.getJSON());
const linkOf = (editor: Editor) => editor.getJSON().content?.[0].content?.[0].marks?.[0];

/** Puts a node in as a command of ours would, without the checks of an input. */
function insert(editor: Editor, type: string, attrs: Record<string, unknown>, content: PmNode[] = []): void {
  const node = editor.schema.nodeFromJSON({ type, attrs, content });
  editor.view.dispatch(editor.state.tr.replaceWith(0, editor.state.doc.content.size, node));
}

describe('links', () => {
  const allowed = ['https://example.com/a', 'http://example.com', 'mailto:a@example.com', 'tel:+62812', '/docs/1', '#part'];
  const refused = [
    'javascript:alert(1)',
    'ftp://example.com',
    'sms:+62812',
    '//evil.com',
    '/\\evil.com',
    '/\t/evil.com',
    'data:text/html,x',
    'https:/one-slash',
    'example.com',
    `https://example.com/${'a'.repeat(2048)}`,
  ];

  test('are taken with the defaults of the schema', () => {
    for (const href of allowed) {
      const { doc, editor } = open(p('word'));
      editor.commands.selectAll();
      editor.commands.setLink({ href });
      expect(linkOf(editor)?.attrs).toEqual({
        href,
        target: '_blank',
        rel: 'noopener noreferrer nofollow',
        class: null,
        title: null,
      });
      expect(shared(doc)).toContain('<link');
    }
  });

  test('that are refused leave the text without a mark', () => {
    for (const href of refused) {
      const { doc, editor } = open(p('word'));
      editor.commands.selectAll();
      editor.commands.setLink({ href });
      editor.commands.setMark('link', { href });
      expect(linkOf(editor)).toBeUndefined();
      expect(shared(doc)).toBe('<paragraph>word</paragraph>');
    }
  });

  test('are made of addresses as they are typed, and of no other scheme', () => {
    const { editor } = open();
    type(editor, 'www.example.com a@example.org ftp://example.com sms:+62812 ');
    const links = (editor.getJSON().content?.[0].content ?? []).flatMap((node) =>
      (node.marks ?? []).map((mark) => [node.text, mark.attrs?.href]),
    );
    expect(links).toEqual([
      ['www.example.com', 'https://www.example.com'],
      ['a@example.org', 'mailto:a@example.org'],
    ]);
  });
});

describe('paste', () => {
  test('reads lines, and one empty line only separates them', () => {
    expect(pastedLines('a\nb')).toEqual(['a', 'b']);
    expect(pastedLines('a\r\n\r\nb\rc\n')).toEqual(['a', 'b', 'c']);
    expect(pastedLines('a\n\n\nb')).toEqual(['a', '', 'b']);
    expect(pastedLines('\n')).toEqual([]);
  });

  test('takes only the plain text, a paragraph a line', () => {
    const { editor } = open(p('<>'));
    editor.commands.selectAll();
    pasteText(editor, '1. one\n\n**two** https://example.com\n', '<h1>Big</h1><img src="https://x.test/a.png">');
    expect(editor.getJSON().content).toEqual([p('1. one'), p('**two** https://example.com')]);
  });

  test('joins the text around the caret', () => {
    const { editor } = open(p('abef'));
    caret(editor, 3);
    pasteText(editor, 'c\nd');
    expect(editor.getJSON().content).toEqual([p('abc'), p('def')]);
  });

  test('keeps the lines inside a code block', () => {
    const { editor } = open(block('codeBlock', [text('x')]));
    caret(editor, 2);
    pasteText(editor, '\r\n\r\ny');
    expect(editor.getJSON().content).toEqual([block('codeBlock', [text('x\n\ny')], { language: null })]);
  });

  test('of cells into a table is plain text too', () => {
    const { editor } = open(block('table', [row(cell('a'), cell('b'))]));
    caret(editor, 5);
    pasteText(editor, 'x', '<table><tr><td>one</td><td>two</td></tr><tr><td>three</td><td>four</td></tr></table>');
    expect(editor.getJSON().content).toEqual([expect.objectContaining({ type: 'table' })]);
    expect(editor.getText({ blockSeparator: ' ' }).split(/\s+/).filter(Boolean)).toEqual(['ax', 'b']);
  });

  test('of an editor’s own clipboard data is plain text too', () => {
    const { editor } = open();
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'const a = 1');
    clipboardData.setData('vscode-editor-data', '{"mode":"javascript"}');
    editor.view.dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    expect(editor.getJSON().content).toEqual([p('const a = 1')]);
  });
});

describe('a local change holds only allowed attributes', () => {
  const linked = (attrs: Record<string, unknown>) => text('x', { type: 'link', attrs });
  const table = (attrs: Record<string, unknown>) => block('table', [row(block('tableCell', [p('a')], attrs))]);

  const cases: Record<string, { put: (editor: Editor) => void; kept: (editor: Editor) => unknown; as: unknown }> = {
    'a link class': {
      put: (editor) => insert(editor, 'paragraph', {}, [linked({ href: '/a', class: 'btn' })]),
      kept: (editor) => linkOf(editor)?.attrs?.class,
      as: null,
    },
    'a link rel and target of its own': {
      put: (editor) => insert(editor, 'paragraph', {}, [linked({ href: '/a', rel: 'me', target: '_self' })]),
      kept: (editor) => [linkOf(editor)?.attrs?.rel, linkOf(editor)?.attrs?.target],
      as: ['noopener noreferrer nofollow', '_blank'],
    },
    'a link that is not allowed': {
      put: (editor) => insert(editor, 'paragraph', {}, [linked({ href: 'javascript:alert(1)' })]),
      kept: (editor) => editor.getJSON().content?.[0],
      as: p('x'),
    },
    'a column width with a null entry': {
      put: (editor) => insert(editor, 'table', {}, [row(block('tableCell', [p()], { colspan: 2, colwidth: [50, null] }))]),
      kept: (editor) => editor.getAttributes('tableCell').colwidth ?? json(editor).includes('"colwidth":null'),
      as: true,
    },
    'a column width of the wrong length': {
      put: (editor) => insert(editor, 'table', {}, table({ colwidth: [50, 60] }).content),
      kept: (editor) => json(editor).includes('"colwidth":null'),
      as: true,
    },
    'a column width out of range': {
      put: (editor) => insert(editor, 'table', {}, table({ colwidth: [5] }).content),
      kept: (editor) => json(editor).includes('"colwidth":null'),
      as: true,
    },
    'a column width that fits': {
      put: (editor) => insert(editor, 'table', {}, table({ colwidth: [50] }).content),
      kept: (editor) => json(editor).includes('"colwidth":[50]'),
      as: true,
    },
    'a list start out of range': {
      put: (editor) => insert(editor, 'orderedList', { start: 2_000_000 }, [block('listItem', [p('a')])]),
      kept: (editor) => editor.getJSON().content?.[0].attrs?.start,
      as: 1,
    },
    'a list start the input rule makes': {
      put: (editor) => type(editor, '0. '),
      kept: (editor) => editor.getJSON().content?.[0].attrs?.start,
      as: 1,
    },
    'a code language that is no tag': {
      put: (editor) => insert(editor, 'codeBlock', { language: 'no tag' }, [text('a')]),
      kept: (editor) => editor.getJSON().content?.[0].attrs?.language,
      as: null,
    },
    'a code language too long, as typed': {
      put: (editor) => type(editor, `\`\`\`${'a'.repeat(33)} `),
      kept: (editor) => editor.getJSON().content?.[0],
      as: block('codeBlock', [], { language: null }),
    },
    'a mark in a code block': {
      put: (editor) => insert(editor, 'codeBlock', {}, [text('a', { type: 'bold' })]),
      kept: (editor) => editor.getJSON().content?.[0].content,
      as: [text('a')],
    },
    'a heading level above six': {
      put: (editor) => insert(editor, 'heading', { level: 9 }, [text('a')]),
      kept: (editor) => editor.getJSON().content?.[0].attrs?.level,
      as: 6,
    },
    'a heading level below one': {
      put: (editor) => insert(editor, 'heading', { level: 0 }, [text('a')]),
      kept: (editor) => editor.getJSON().content?.[0].attrs?.level,
      as: 1,
    },
    'a check item id that is no lowercase UUID': {
      put: (editor) => insert(editor, 'taskList', {}, [block('taskItem', [p()], { id: UUID.toUpperCase() })]),
      kept: (editor) => editor.getJSON().content?.[0].content?.[0].attrs?.id,
      as: null,
    },
    'an image without an allowed address': {
      put: (editor) => insert(editor, 'image', { src: 'https://x.test/a.png' }),
      kept: (editor) => json(editor).includes('"image"'),
      as: false,
    },
    'an image that is all a cell holds': {
      put: (editor) => insert(editor, 'table', {}, [row(block('tableCell', [block('image', [], { src: null })]))]),
      kept: (editor) => [json(editor).includes('"image"'), json(editor).includes('"tableCell"')],
      as: [false, true],
    },
    'a mention without a valid id': {
      put: (editor) => insert(editor, 'paragraph', {}, [text('a'), block('mention', [], { id: 'me' }), text('b')]),
      kept: (editor) => editor.getJSON().content?.[0],
      as: p('ab'),
    },
    'two images and a mention at once': {
      put: (editor) => {
        const nodes = [
          block('image', [], { src: 'x' }),
          block('paragraph', [block('mention', [], { id: null })]),
          block('image', [], { src: `/v1/blobs/${UUID}` }),
          block('image'),
        ].map((node) => editor.schema.nodeFromJSON(node));
        editor.view.dispatch(editor.state.tr.replaceWith(0, editor.state.doc.content.size, nodes));
      },
      kept: (editor) => editor.getJSON().content?.map((node) => node.type),
      as: ['paragraph', 'image'],
    },
  };

  for (const [name, { put, kept, as }] of Object.entries(cases)) {
    test(name, async () => {
      const codec = await loadDocCodec();
      const { doc, editor } = open();
      // Checked at every write: a repair in a later dispatch would leave one write with the other value.
      const atWrites: unknown[] = [];
      doc.on('update', () => atWrites.push(...codec.validateDoc(editor.getJSON())));
      put(editor);
      expect(kept(editor)).toEqual(as);
      expect(await violations(editor)).toEqual([]);
      expect(atWrites).toEqual([]);
    });
  }

  test('also when only an attribute or a mark is set on what was there', async () => {
    const { editor } = open(block('heading', [text('a')]), table({}), p('word'));
    editor.view.dispatch(editor.state.tr.setNodeAttribute(0, 'level', 8));
    editor.view.dispatch(editor.state.tr.setNodeAttribute(5, 'colwidth', [1]));
    const from = editor.state.doc.content.size - 5;
    editor.view.dispatch(editor.state.tr.addMark(from, from + 4, editor.schema.marks.link.create({ href: 'ftp://x' })));
    expect(await violations(editor)).toEqual([]);
    expect(json(editor)).toContain('"level":6');
    expect(json(editor)).not.toContain('"link"');
  });

  test('also for what another plugin appends to a change', async () => {
    const { editor } = open(p('a'));
    const bad = editor.schema.nodes.heading.create({ level: 7 });
    const slice = new Slice(Fragment.from(bad), 0, 0);
    const { Plugin } = await import('@tiptap/pm/state');
    editor.registerPlugin(
      new Plugin({
        appendTransaction: (transactions, _old, state) =>
          transactions.some((tr) => tr.getMeta('poke')) ? state.tr.replace(0, 0, slice) : null,
      }),
    );
    editor.view.dispatch(editor.state.tr.insertText('b', 1).setMeta('poke', true));
    expect(await violations(editor)).toEqual([]);
  });
});

describe('a local change holds only allowed marks', () => {
  test('a node that is not text carries none', async () => {
    const { editor } = open();
    editor.commands.toggleBold();
    type(editor, 'a');
    editor.commands.setHardBreak();
    type(editor, 'b');
    editor.commands.selectAll();
    editor.commands.setLink({ href: '/a' });

    const inline = editor.getJSON().content?.[0].content ?? [];
    expect(inline.map((node) => [node.type, node.marks?.map((mark) => mark.type) ?? []])).toEqual([
      ['text', ['link', 'bold']],
      ['hardBreak', []],
      ['text', ['link', 'bold']],
    ]);
    expect(await violations(editor)).toEqual([]);
  });

  test('a repair keeps the marks chosen for what is typed next', () => {
    const { editor } = open(p('a'));
    const bold = editor.schema.marks.bold.create();
    const hardBreak = editor.schema.nodes.hardBreak.create(null, null, [bold]);
    caret(editor, 2);
    editor.view.dispatch(editor.state.tr.insert(2, hardBreak).setStoredMarks([bold]));
    type(editor, 'b');
    expect(editor.getJSON().content?.[0].content?.at(-1)).toEqual(text('b', { type: 'bold' }));
  });

  // Two people formatting the same text at once can leave it so.
  test('text typed into code that carries another mark is code only', () => {
    const { editor } = open(block('paragraph', [text('ab', { type: 'underline' }, { type: 'code' })]));
    caret(editor, 2);
    type(editor, 'x');
    const inline = editor.getJSON().content?.[0].content ?? [];
    expect(inline.map((node) => [node.text, node.marks?.map((mark) => mark.type)])).toEqual([
      ['a', ['underline', 'code']],
      ['x', ['code']],
      ['b', ['underline', 'code']],
    ]);
  });
});

describe('text a person did not touch', () => {
  const oddHeading = block('heading', [text('old', { type: 'link', attrs: { href: 'ftp://x', class: 'a' } })], {
    level: 9,
  });
  const oddList = block('orderedList', [block('listItem', [p('item')])], { start: 0 });
  const oddItem = block('taskList', [block('taskItem', [p('todo')], { id: 'NOPE' })]);

  const attributesOf = (doc: Y.Doc) =>
    doc
      .getXmlFragment('default')
      .toArray()
      .slice(0, 3)
      .map((node) => node.toString());

  test('is not repaired, also not when the person types beside or inside it', () => {
    const { doc, editor } = open(oddHeading, oddList, oddItem, p('mine'));
    const before = attributesOf(doc);
    const start = written(doc);
    editor.commands.selectAll();
    expect(unchanged(doc, start)).toBe(true);

    caret(editor, 'end');
    type(editor, 'x');
    expect(attributesOf(doc)).toEqual(before);

    // Inside the list: the text is the person's, the list's own start is not.
    caret(editor, editor.state.doc.child(0).nodeSize + 4);
    type(editor, 'y');
    expect(shared(doc)).toContain('iytem');
    expect(shared(doc)).toContain('start="0"');
  });
});

describe('what has no button yet', () => {
  test('an image shows a placeholder and loads nothing, a mention shows its label', () => {
    const image = block('image', [], { src: `/v1/blobs/${UUID}`, alt: 'A chart', width: 40 });
    const mention = block('mention', [], { id: UUID, label: 'Ada' });
    const { editor } = open(image, block('paragraph', [mention]), block('table', [row(cell('a'))]));
    const { dom } = editor.view;
    expect(dom.querySelector('img:not(.ProseMirror-separator)')).toBeNull();
    expect(dom.innerHTML).not.toContain('/v1/blobs/');
    expect(dom.querySelector('[data-doc-image]')?.getAttribute('aria-label')).toBe('A chart');
    // A node view set by Tiptap would win over the plugin of a later part.
    expect(Object.keys(editor.view.props.nodeViews ?? {})).not.toContain('image');
    expect(Object.keys(editor.view.props.nodeViews ?? {})).not.toContain('mention');
    expect(dom.querySelector('[data-type="mention"]')?.textContent).toBe('@Ada');
    expect(dom.querySelector('td')?.textContent).toBe('a');
    expect(editor.getJSON().content?.[0].attrs).toEqual({ ...image.attrs, title: null, height: null });
  });

  test('typing makes no image, and HTML holds none', () => {
    const { editor } = open();
    type(editor, `![a](/v1/blobs/${UUID}) `);
    expect(json(editor)).not.toContain('"image"');
    expect(editor.schema.nodes.image.spec.parseDOM).toEqual([]);
  });

  test('the parts that write on their own are not there', () => {
    const names = open().editor.extensionManager.extensions.map((extension) => extension.name);
    expect(names).not.toContain('undoRedo');
    expect(names).not.toContain('trailingNode');
    const table = open().editor.extensionManager.extensions.find((extension) => extension.name === 'table');
    expect(table?.options.resizable).toBe(false);
  });
});
