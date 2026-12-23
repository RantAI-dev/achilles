// Pasting formatted text: what of a source's HTML arrives, the limits, and that nothing else does.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import type { PmNode } from '../../../../../lib/docCodec';
import { resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import type { Script } from '../../__tests__/screenHarness';
import { TABLE_TOO_LARGE, TOO_LARGE } from '../limits';
import { blocks, editorOf, endOfBlock, opened, place, textBox, unchanged, violations, written } from './support';
import { GOOGLE_DOCS, WEB_PAGE, WORD } from './pasteSamples';

beforeEach(() => void toast.dismiss());
afterEach(() => resetDemo());

interface Clip {
  html?: string;
  text?: string;
  vscode?: string;
}

function paste({ html = '', text = '', vscode = '' }: Clip): void {
  const values: Record<string, string> = { 'text/html': html, 'text/plain': text, 'vscode-editor-data': vscode };
  const clipboardData = {
    getData: (type: string) => values[type] ?? '',
    files: [],
    types: Object.keys(values).filter((type) => values[type]),
  };
  act(() => void fireEvent.paste(textBox(), { clipboardData }));
}

/** A node on one line: its name, what differs from the default, its text with marks. */
function draw(node: PmNode): string {
  if (node.type === 'text') {
    const marks = (node.marks ?? []).map((mark) => (mark.type === 'link' ? `link=${mark.attrs!.href}` : mark.type));
    return marks.length > 0 ? `<${marks.join(' ')}>${node.text}</>` : node.text!;
  }
  const attrs = node.attrs ?? {};
  const shown = [
    attrs.level,
    attrs.start === 1 ? null : attrs.start,
    attrs.language,
    attrs.align,
    attrs.colspan === 1 ? null : attrs.colspan && `c${attrs.colspan}`,
    attrs.rowspan === 1 ? null : attrs.rowspan && `r${attrs.rowspan}`,
    node.type === 'taskItem' ? (attrs.checked ? 'x' : 'o') : null,
  ].filter((value) => value !== null && value !== undefined && value !== false && value !== '');
  const name = node.type + (shown.length > 0 ? `(${shown.join(',')})` : '');
  const inline = ['paragraph', 'heading', 'codeBlock'].includes(node.type);
  if (inline) return `${name} ${(node.content ?? []).map(draw).join('')}`.trimEnd();
  return node.content ? `${name} [${node.content.map(draw).join(' | ')}]` : name;
}

const drawn = () => blocks().map(draw);
const p = (value: string) => `paragraph ${value}`.trimEnd();

/** What the Google Docs sample does not hold. */
const MORE: PmNode[] = [
  { type: 'blockquote', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'two  spaces', marks: [{ type: 'code' }] }] }] },
  { type: 'codeBlock', attrs: { language: 'ts' }, content: [{ type: 'text', text: 'if (a) {\n\tb();\n}' }] },
  { type: 'horizontalRule' },
  { type: 'paragraph', content: [{ type: 'text', text: 'line' }, { type: 'hardBreak' }, { type: 'text', text: 'next' }] },
];

const NOWHERE = '99999999-2222-4333-8444-555555555555';

/** A document of one empty paragraph, with the caret in it. */
async function empty(script?: Script) {
  const doc = await opened({ lines: [''], script });
  place(1);
  return doc;
}

describe('pasting from other sources', () => {
  it('takes what Google Docs copied', async () => {
    await empty();
    paste({ html: GOOGLE_DOCS, text: 'Vendor review' });
    expect(drawn()).toEqual([
      'heading(1) Vendor review',
      p('Ship the <bold>badge printer</> order, <italic>today</> or <strike>never</>.'),
      p(''),
      p('<link=https://example.com/quote>The quote</>'),
      `bulletList [listItem [${p('Catering')} | bulletList [listItem [${p('Two vendors')}]]] | listItem [${p('Venue')}]]`,
      `orderedList(3) [listItem [${p('Sign')}]]`,
      `taskList [taskItem(x) [${p('Book the room')}]]`,
      `table [tableRow [tableCell [${p('Owner')}] | tableCell [${p('Due')}]] | tableRow [tableCell [${p('Jordan')}] | tableCell [${p('Friday')}]]]`,
      p(''),
    ]);
    expect(await violations()).toEqual([]);
  }, 20000);

  it('takes what Word copied, with its lists and merged cells', async () => {
    await empty();
    paste({ html: WORD, text: 'Run of show' });
    expect(drawn().slice(0, 7)).toEqual([
      'heading(2) Run of show',
      p('Doors open at <bold>nine</>.'),
      p(''),
      `bulletList [listItem [${p('Coffee')} | bulletList [listItem [${p('Oat milk')}]]] | listItem [${p('Badges')}]]`,
      `orderedList [listItem [${p('Welcome')}] | listItem [${p('Keynote')}]]`,
      p('After lunch'),
      `table [tableRow [tableCell [${p('<bold>Slot</>')}] | tableCell(c2) [${p('Speaker')}]] | tableRow [tableCell(r2) [${p('10:00')}] | tableCell [${p('Alex')}] | tableCell [${p('Taylor')}]] | tableRow [tableCell [${p('Q&A')}] | tableCell [paragraph]]]`,
    ]);
    expect(await violations()).toEqual([]);
  }, 20000);

  it('takes a web page without its scripts, hidden parts and picture addresses, and asks for nothing', async () => {
    const asked: string[] = [];
    // The app asks through its transport, which does not pass the global `fetch`; both are watched.
    await empty((req, pass) => {
      asked.push(req.path);
      return pass();
    });
    asked.length = 0;
    const real = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      asked.push(String(input));
      return Promise.reject(new Error('no requests'));
    }) as typeof fetch;
    try {
      paste({ html: WEB_PAGE, text: 'Offsite notes' });
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(asked).toEqual([]);
      // The same watch sees a paste that does ask: a picture of another document is registered here.
      paste({ html: `<img data-doc-image="" data-blob="${NOWHERE}" data-source="${NOWHERE}">` });
      await waitFor(() => expect(asked).toHaveLength(1), { timeout: 5000 });
    } finally {
      globalThis.fetch = real;
    }
    expect(drawn()).toEqual([
      'heading(3) Offsite <italic>notes</>',
      p('Read the <link=https://example.com/agenda>agenda</>, not the trap.'),
      p('Floor plan'),
      `blockquote [${p('Keep it <code>small</>.')}]`,
      'codeBlock(ts) const a = 1;\n  const b = 2;',
      'horizontalRule',
      `taskList [taskItem(x) [${p('Done')}] | taskItem(o) [${p('Open')}]]`,
      p('vector text'),
    ]);
    expect(JSON.stringify(blocks())).not.toContain('tracker.example');
    expect('stolen' in window).toBe(false);
    expect(await violations()).toEqual([]);
  }, 20000);

  it('keeps what a drawing and a text box show, and not the stand-in of a player', async () => {
    await empty();
    const html = [
      '<svg><title>tip</title><desc>about</desc>',
      '<defs><text>unused</text></defs><text>Stage</text><text><tspan>Bar </tspan><tspan>area</tspan></text></svg>',
      '<textarea>first line\n  second &lt;b&gt;</textarea>',
      '<object>no plugin</object><video>no video</video><audio>no sound</audio><iframe>no frame</iframe>',
    ].join('');
    paste({ html, text: 'x' });
    expect(drawn()).toEqual([p('Stage'), p('Bar area'), p('first linehardBreak  second <b>')]);
    expect(await violations()).toEqual([]);
  }, 20000);

  it('never hands the HTML to the page to parse', async () => {
    await empty();
    // Only a parser apart from the page runs and loads nothing; happy-dom shows no difference, so
    // this watches the door itself.
    let owner = Object.getPrototypeOf(document.createElement('div')) as object;
    while (!Object.getOwnPropertyDescriptor(owner, 'innerHTML')) owner = Object.getPrototypeOf(owner) as object;
    const real = Object.getOwnPropertyDescriptor(owner, 'innerHTML')!;
    const parsed: string[] = [];
    Object.defineProperty(owner, 'innerHTML', {
      ...real,
      set(this: Element, value: string) {
        if (this.ownerDocument === document && value.includes('marked')) parsed.push(value);
        real.set!.call(this, value);
      },
    });
    try {
      paste({ html: '<p class="marked">seen</p>', text: 'seen' });
    } finally {
      Object.defineProperty(owner, 'innerHTML', real);
    }
    expect(drawn()).toEqual([p('seen')]);
    expect(parsed).toEqual([]);
  }, 20000);

  it('takes back what was copied from this editor as it was', async () => {
    await empty();
    paste({ html: GOOGLE_DOCS, text: 'x' });
    act(() => void editorOf().commands.setContent({ type: 'doc', content: [...blocks(), ...MORE] }));
    const source = drawn();
    const clip: Record<string, string> = {};
    const clipboardData = { clearData: () => {}, setData: (type: string, value: string) => void (clip[type] = value) };
    act(() => textBox().blur());
    act(() => void editorOf().commands.selectAll());
    act(() => void fireEvent.copy(textBox(), { clipboardData }));
    act(() => void editorOf().commands.clearContent());
    paste({ html: clip['text/html'], text: clip['text/plain'] });
    expect(drawn()).toEqual(source);
    expect(await violations()).toEqual([]);
  }, 20000);

  it('joins one paragraph into the text around the caret', async () => {
    await opened();
    place(endOfBlock(editorOf(), 0));
    paste({ html: '<p> <b>now</b></p>', text: 'now' });
    expect(drawn()[0]).toBe(p('Launch plan<bold>now</>'));
  }, 20000);

  it('is one undo step', async () => {
    const doc = await empty();
    act(() => void editorOf().commands.insertContent('typed'));
    paste({ html: GOOGLE_DOCS, text: 'x' });
    await doc.settle();
    expect(blocks().length).toBeGreaterThan(5);
    act(() => void editorOf().commands.undo());
    expect(drawn()).toEqual([p('typed')]);
  }, 20000);
});

describe('pasting as plain text', () => {
  it('does so with Ctrl+Shift+V', async () => {
    await empty();
    act(() => void fireEvent.keyDown(textBox(), { key: 'Shift', keyCode: 16, shiftKey: true }));
    paste({ html: '<h1><b>Loud</b></h1>', text: 'Loud' });
    expect(drawn()).toEqual([p('Loud')]);
    act(() => void fireEvent.keyUp(textBox(), { key: 'Shift', keyCode: 16 }));
    paste({ html: '<p><b>quiet</b></p>', text: 'quiet' });
    expect(drawn()).toEqual([p('Loud<bold>quiet</>')]);
  }, 20000);

  it('puts only text in a code block', async () => {
    await empty();
    act(() => void editorOf().commands.setCodeBlock());
    paste({ html: '<h1><b>Loud</b></h1>', text: 'Loud' });
    expect(drawn()[0]).toBe('codeBlock Loud');
  }, 20000);

  it('makes no list of "1. one" and no code block of VS Code text', async () => {
    await empty();
    paste({ text: '1. one' });
    expect(drawn()).toEqual([p('1. one')]);
    paste({ text: '\nlet a = 1;\nlet b = 2;', vscode: JSON.stringify({ mode: 'typescript' }) });
    expect(blocks().map((node) => node.type)).toEqual(['paragraph', 'paragraph']);
  }, 20000);
});

const rows = (count: number, cols: number) =>
  `<table>${`<tr>${'<td>a</td>'.repeat(cols)}</tr>`.repeat(count)}</table>`;

describe('the limits of a paste', () => {
  it('takes a table of 500 rows, and makes lines of one with 501 or with 51 columns', async () => {
    await empty();
    paste({ html: rows(500, 1), text: 'a' });
    expect(blocks()[0].content).toHaveLength(500);
    expect(await violations()).toEqual([]);

    act(() => void editorOf().commands.clearContent());
    paste({ html: rows(501, 2), text: 'a' });
    expect(blocks()).toHaveLength(501);
    expect(drawn()[0]).toBe(p('a\ta'));
    expect(await violations()).toEqual([]);

    act(() => void editorOf().commands.clearContent());
    paste({ html: rows(2, 51), text: 'a' });
    expect(blocks().map((node) => node.type)).toEqual(['paragraph', 'paragraph']);
    expect(await violations()).toEqual([]);
  }, 60000);

  it('refuses a paste that is too large as a whole, with a message and no change', async () => {
    await empty();
    const before = written();
    paste({ html: `<p>${'word '.repeat(200)}</p>`.repeat(600), text: 'word' });
    expect(unchanged(before)).toBe(true);
    expect(await screen.findByText(TOO_LARGE)).toBeTruthy();
    paste({ html: '<p>small</p>', text: 'small' });
    expect(unchanged(before)).toBe(false);
  }, 60000);

  it('cuts a paragraph that is too long into several', async () => {
    await empty();
    paste({ html: `<p>${'é'.repeat(50_000)}</p>`, text: 'é' });
    expect(blocks().length).toBe(2);
    expect(blocks().map((node) => node.content![0].text!).join('')).toBe('é'.repeat(50_000));
    expect(await violations()).toEqual([]);
  }, 30000);

  it('flattens what is nested deeper than allowed, and keeps the text', async () => {
    const open = ['<blockquote>', '<ul><li>', '<table><tr><td>', '<div>', '<ol><li><p>x</p>', '<b><i>'];
    const close = ['</blockquote>', '</li></ul>', '</td></tr></table>', '</div>', '</li></ol>', '</i></b>'];
    // A fixed sequence, so a failure can be run again.
    let seed = 7;
    const next = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    for (const levels of [12, 40, 120, 400]) {
      await empty();
      const picked = Array.from({ length: levels }, () => next(open.length));
      const html = `${picked.map((i) => open[i]).join('')}deep down${picked
        .reverse()
        .map((i) => close[i])
        .join('')}`;
      paste({ html, text: 'deep down' });
      expect(editorOf().state.doc.textContent).toContain('deep down');
      expect(await violations()).toEqual([]);
      resetDemo();
      document.body.innerHTML = '';
    }
  }, 60000);
});

describe('pasting into a table', () => {
  const cellTexts = () => blocks()[0].content!.map((row) => row.content!.map((cell) => draw(cell.content![0])));

  async function inTable(table: string) {
    await empty();
    paste({ html: table, text: 'a' });
    place(4);
  }

  it('fills the cells from the caret', async () => {
    await inTable('<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>');
    paste({ html: '<table><tr><td>1</td><td>2</td></tr></table>', text: '1\t2' });
    expect(cellTexts()).toEqual([
      [p('1'), p('2')],
      [p('c'), p('d')],
    ]);
    expect(await violations()).toEqual([]);
  }, 20000);

  it('refuses cells that would make the table too wide', async () => {
    await inTable(rows(1, 50));
    const two = { html: '<table><tr><td>1</td><td>2</td></tr></table>', text: '1\t2' };
    paste(two);
    expect(cellTexts()[0].slice(0, 2)).toEqual([p('1'), p('2')]);

    // The last cell: the second pasted cell would be the 51st column.
    place(editorOf().state.doc.child(0).nodeSize - 5);
    const before = written();
    paste(two);
    expect(unchanged(before)).toBe(true);
    expect(await screen.findByText(TABLE_TOO_LARGE)).toBeTruthy();
    expect(await violations()).toEqual([]);
  }, 30000);
});
