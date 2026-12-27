// The `/` menu in a shared document, typed over the real screen.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, within } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { Minus } from 'lucide-react';
import * as Y from 'yjs';
import { ALEX_ID } from '../../comments/__tests__/support';
import { pasteText } from '../../editor/__tests__/helpers';
import type { SlashItem } from '../../editor/parts';
import {
  addPart,
  blocks,
  chosen,
  cleanUp,
  closed,
  compose,
  editor,
  key,
  lastBlock,
  listbox,
  newLine,
  opened,
  options,
  setUp,
  sharedText,
  textbox,
  wait,
  write,
} from './support';

beforeEach(setUp);
afterEach(cleanUp);

const COMMANDS = [
  'Text',
  'Heading 1',
  'Heading 2',
  'Heading 3',
  'Bulleted list',
  'Numbered list',
  'Checklist',
  'Quote',
  'Code block',
  'Divider',
];

const item = (label: string, group: SlashItem['group'], run: (editor: Editor) => void = () => {}): SlashItem => ({
  id: label,
  label,
  keywords: ['photo'],
  icon: Minus,
  group,
  run,
});

const undo = () => act(() => void editor().commands.undo());

describe('the / menu', () => {
  it('1: opens at the start of a block or after a space, and keeps the focus in the text', async () => {
    await opened();
    write('/');
    expect(options()).toEqual(COMMANDS);
    newLine();
    write('and /');
    expect(closed()).toBe(false);
    newLine();
    write('12/24 and/or http://example.com');
    expect(closed()).toBe(true);
  }, 20000);

  it('1: never in a code block, inline code or a link', async () => {
    await opened();
    write('/');
    expect(closed()).toBe(false);
    act(() => void editor().chain().focus('end').splitBlock().setCodeBlock().run());
    write('/');
    expect(closed()).toBe(true);
    act(() => void editor().chain().focus('end').exitCode().setMark('code').run());
    write('a /');
    expect(closed()).toBe(true);
    newLine();
    const linked = { type: 'text', text: 'see  here', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] };
    act(() => void editor().chain().unsetAllMarks().insertContent(linked).run());
    act(() => void editor().commands.setTextSelection(editor().state.selection.from - 'here'.length - 1));
    expect(editor().isActive('link')).toBe(true);
    write('/');
    expect(closed()).toBe(true);
  }, 20000);

  it.each([
    ['editor', false, 'paragraph:/'],
    ['commenter', true, 'paragraph:'],
    ['viewer', true, 'paragraph:'],
  ] as const)('1: typing a slash as %s', async (role, isClosed, block) => {
    // The line is made before the role is lowered, so every role types at the same place.
    const doc = await opened();
    if (role !== 'editor') {
      act(() => doc.h.room.setRole(ALEX_ID, role));
      await doc.settle();
    }
    write('/');
    await wait();
    expect(lastBlock()).toBe(block);
    expect(closed()).toBe(isClosed);
  }, 20000);

  it('1: closes when the role is lowered while it is open', async () => {
    const doc = await opened();
    write('/');
    await doc.settle();
    expect(closed()).toBe(false);
    act(() => doc.h.room.setRole(ALEX_ID, 'commenter'));
    await doc.settle();
    expect(editor().isEditable).toBe(false);
    expect(closed()).toBe(true);
  }, 20000);

  it('1: not from a paste or an undo', async () => {
    await opened();
    write('/');
    expect(closed()).toBe(false);
    newLine();
    act(() => pasteText(editor(), '/'));
    expect(lastBlock()).toBe('paragraph:/');
    expect(closed()).toBe(true);
    newLine();
    write('/x');
    await wait(600);
    act(() => void editor().commands.deleteRange({ from: editor().state.selection.from - 2, to: editor().state.selection.from }));
    undo();
    expect(lastBlock()).toBe('paragraph:/x');
    expect(closed()).toBe(true);
  }, 20000);

  it("1: not from somebody else's change", async () => {
    const doc = await opened();
    write('a');
    await doc.settle();
    const last = doc.h.room.doc.getXmlFragment('default').length - 1;
    act(() => doc.h.room.edit((fragment) => sharedText(fragment, last).insert(0, '/')));
    await doc.settle();
    act(() => void editor().commands.setTextSelection(editor().state.doc.content.size - 2));
    expect(lastBlock()).toBe('paragraph:/a');
    expect(closed()).toBe(true);
    newLine();
    write('/');
    expect(closed()).toBe(false);
  }, 20000);

  it('1: neither opens nor takes while an input method composes', async () => {
    await opened();
    compose('compositionstart');
    write('/');
    expect(closed()).toBe(true);
    compose('compositionend');
    await wait();
    expect(closed()).toBe(false);
    compose('compositionstart');
    key('Enter', { isComposing: true });
    key('Tab', { keyCode: 229 });
    expect(lastBlock()).toBe('paragraph:/');
    compose('compositionend');
    await wait();
    key('ArrowDown');
    key('Enter');
    expect(lastBlock()).toBe('heading1:');
  }, 20000);

  it('1: not once an input method is done with text beside a slash it did not type', async () => {
    await opened();
    compose('compositionstart');
    write('/');
    compose('compositionend');
    await wait();
    expect(closed()).toBe(false);
    newLine();
    act(() => pasteText(editor(), '/'));
    compose('compositionstart');
    write('h');
    compose('compositionend');
    await wait();
    expect(lastBlock()).toBe('paragraph:/h');
    expect(closed()).toBe(true);
  }, 20000);

  it('2: lists the commands and then the items of the parts, in their groups', async () => {
    addPart({ name: 'one', slashItems: [item('Picture', 'insert'), item('Callout', 'text')] });
    addPart({ name: 'two', slashItems: [item('Table', 'insert')] });
    await opened();
    write('/');
    const groups = within(listbox()!)
      .getAllByRole('group')
      .map((group) => [
        document.getElementById(group.getAttribute('aria-labelledby')!)!.textContent,
        within(group).getAllByRole('option').map((option) => option.textContent),
      ]);
    expect(groups).toEqual([
      ['Text', ['Text', 'Heading 1', 'Heading 2', 'Heading 3', 'Callout']],
      ['Lists', ['Bulleted list', 'Numbered list', 'Checklist']],
      ['Insert', ['Quote', 'Code block', 'Divider', 'Picture', 'Table']],
    ]);
  }, 20000);

  it('2: leaves out what cannot run at this place', async () => {
    await opened();
    write('/quo');
    expect(options()).toEqual(['Quote']);
    act(() => void editor().chain().focus('end').splitBlock().toggleBulletList().run());
    write('/');
    expect(options()).toContain('Numbered list');
    expect(options()).not.toContain('Quote');
  }, 20000);

  it('3: filters by label and keywords, and closes when nothing matches', async () => {
    await opened();
    write('/HEAD');
    expect(options()).toEqual(['Heading 1', 'Heading 2', 'Heading 3']);
    newLine();
    write('/todo');
    expect(options()).toEqual(['Checklist']);
    write('x');
    expect(closed()).toBe(true);
    key('Enter');
    expect(blocks().at(-2)).toBe('paragraph:/todox');
    write('/');
    expect(closed()).toBe(false);
    write(' ');
    expect(closed()).toBe(true);
  }, 20000);

  it('4: moves with the keys, names the chosen item on the text, and scrolls it into view', async () => {
    const shown: string[] = [];
    const before = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      shown.push(this.textContent ?? '');
    };
    try {
      await opened();
      write('/');
      const named = () => textbox().getAttribute('aria-activedescendant');
      expect(textbox().getAttribute('aria-controls')).toBe(listbox()!.id);
      expect(named()).toBe(chosen().id);
      key('ArrowUp');
      expect(chosen().textContent).toBe('Divider');
      expect(named()).toBe(chosen().id);
      expect(shown.at(-1)).toBe('Divider');
      key('ArrowDown');
      expect(chosen().textContent).toBe('Text');
      key('End');
      expect(chosen().textContent).toBe('Divider');
      key('Home');
      expect(chosen().textContent).toBe('Text');
      key('ArrowDown');
      key('Tab');
      expect(lastBlock()).toBe('heading1:');
      expect(closed()).toBe(true);
      expect(named()).toBeNull();
    } finally {
      Element.prototype.scrollIntoView = before;
    }
  }, 20000);

  it('4: takes the item the pointer presses, and the press keeps the focus', async () => {
    await opened();
    write('/');
    const option = within(listbox()!).getByRole('option', { name: 'Heading 2' });
    act(() => void fireEvent.mouseEnter(option));
    expect(chosen().textContent).toBe('Heading 2');
    expect(fireEvent.mouseDown(option)).toBe(false);
    act(() => void fireEvent.click(option));
    expect(lastBlock()).toBe('heading2:');
  }, 20000);

  it('4: stays closed for this slash after Escape', async () => {
    await opened();
    write('/h');
    key('Escape');
    expect(closed()).toBe(true);
    write('e');
    expect(closed()).toBe(true);
    const place = editor().state.selection.from;
    act(() => void editor().commands.setTextSelection(1));
    act(() => void editor().commands.setTextSelection(place));
    write('a');
    expect(closed()).toBe(true);
    key('Enter');
    expect(blocks().at(-2)).toBe('paragraph:/hea');
    write('/');
    expect(closed()).toBe(false);
  }, 20000);

  it('4: holds Escape for this slash also while nothing matches, and leaves the other keys', async () => {
    await opened();
    write('/xyz');
    expect(closed()).toBe(true);
    const taken = (name: string) => {
      let kept = true;
      act(() => void (kept = fireEvent.keyDown(textbox(), { key: name })));
      return !kept;
    };
    expect(taken('ArrowDown')).toBe(false);
    expect(taken('Home')).toBe(false);
    key('Escape');
    const to = editor().state.selection.from;
    act(() => void editor().commands.deleteRange({ from: to - 2, to }));
    expect(lastBlock()).toBe('paragraph:/x');
    expect(closed()).toBe(true);
  }, 20000);

  it.each([
    ['text', 'paragraph:Ask '],
    ['h1', 'heading1:Ask '],
    ['h3', 'heading3:Ask '],
    ['bulleted', 'bulletList:Ask '],
    ['numbered', 'orderedList:Ask '],
    ['check', 'taskList:Ask '],
    ['quote', 'blockquote:Ask '],
    ['code', 'codeBlock:Ask '],
  ])('5: /%s takes the word away and runs, as one undo step', async (word, block) => {
    await opened();
    write(`Ask /${word}`);
    const before = blocks();
    key('Enter');
    expect(blocks()).toEqual([...before.slice(0, -1), block]);
    undo();
    expect(blocks()).toEqual(before);
  }, 20000);

  it('5: puts in a divider as one undo step, and typing after it is its own', async () => {
    await opened();
    write('/divider');
    const before = blocks();
    key('Enter');
    expect(blocks().slice(before.length - 1)).toEqual(['horizontalRule:', 'paragraph:']);
    write('after');
    undo();
    expect(blocks().slice(before.length - 1)).toEqual(['horizontalRule:', 'paragraph:']);
    undo();
    expect(blocks()).toEqual(before);
  }, 20000);

  it('5: changes nothing when the chosen command cannot run any more', async () => {
    await opened();
    write('/quo');
    const option = within(listbox()!).getByRole('option', { name: 'Quote' });
    // Changed and chosen before the list is drawn again. A list item's first paragraph takes no quote.
    act(() => {
      editor().commands.toggleBulletList();
      fireEvent.click(option);
    });
    expect(lastBlock()).toBe('bulletList:/quo');
    expect(closed()).toBe(true);
  }, 20000);

  it('5: only takes the word away for the type the block has, and leaves it where it is', async () => {
    await opened();
    act(() => void editor().commands.toggleBulletList());
    write('/text');
    key('Enter');
    expect(lastBlock()).toBe('bulletList:');
  }, 20000);

  it('5: hands an item of a part the text without the word', async () => {
    const seen: string[] = [];
    addPart({ name: 'files', slashItems: [item('Picture', 'insert', (given) => seen.push(given.state.doc.lastChild!.textContent))] });
    await opened();
    write('Ask /photo');
    key('Enter');
    expect(seen).toEqual(['Ask ']);
    expect(lastBlock()).toBe('paragraph:Ask ');
  }, 20000);

  it('6: follows text that somebody else puts before the word', async () => {
    const doc = await opened();
    write('/h2');
    await doc.settle();
    const last = doc.h.room.doc.getXmlFragment('default').length - 1;
    act(() => doc.h.room.edit((fragment) => sharedText(fragment, last).insert(0, 'Note ')));
    act(() => doc.h.room.edit((fragment) => fragment.insert(0, [new Y.XmlElement('paragraph')])));
    await doc.settle();
    expect(lastBlock()).toBe('paragraph:Note /h2');
    expect(options()).toEqual(['Heading 2']);
    key('Enter');
    expect(lastBlock()).toBe('heading2:Note ');
  }, 20000);

  // With their letter the word would still find something, so only closing keeps it.
  it('6: closes when somebody else types inside the word, and keeps what they typed', async () => {
    const doc = await opened();
    write('/ea');
    await doc.settle();
    expect(options()[0]).toBe('Heading 1');
    const last = doc.h.room.doc.getXmlFragment('default').length - 1;
    act(() => doc.h.room.edit((fragment) => sharedText(fragment, last).insert(1, 'h')));
    await doc.settle();
    expect(lastBlock()).toBe('paragraph:/hea');
    expect(closed()).toBe(true);
    key('Enter');
    expect(blocks()).toContain('paragraph:/hea');
  }, 20000);

  it.each([
    ['right before the slash', 0, 'a'],
    ['after the word', 3, 'ad'],
  ])('6: never takes away what somebody else typed %s', async (_, at, typed) => {
    const doc = await opened();
    write('/he');
    await doc.settle();
    expect(closed()).toBe(false);
    const last = doc.h.room.doc.getXmlFragment('default').length - 1;
    act(() => doc.h.room.edit((fragment) => sharedText(fragment, last).insert(at, typed)));
    await doc.settle();
    key('Enter');
    // Either the list followed the word and left their text, or it closed and Enter split the line.
    expect(blocks().join()).toContain(typed);
  }, 20000);

  it('6: stays closed after Escape while somebody else types before it', async () => {
    const doc = await opened();
    write('/h');
    key('Escape');
    await doc.settle();
    const last = doc.h.room.doc.getXmlFragment('default').length - 1;
    act(() => doc.h.room.edit((fragment) => sharedText(fragment, last).insert(0, 'Note ')));
    await doc.settle();
    write('e');
    expect(lastBlock()).toBe('paragraph:Note /he');
    expect(closed()).toBe(true);
  }, 20000);

  it('7: stays inside the window, above the caret and above the keyboard', async () => {
    const view = Object.assign(new EventTarget(), { offsetTop: 0, height: 800, width: 390, scale: 1 });
    const kept = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: view });
    try {
      await opened();
      let caretTop = 100;
      editor().view.coordsAtPos = () => ({ left: 370, right: 370, top: caretTop, bottom: caretTop + 20 });
      write('/');
      const box = () => listbox()!.parentElement!;
      const column = box().parentElement!;
      column.getBoundingClientRect = () => new DOMRect(0, 0, 390, 800);
      Object.defineProperty(column, 'clientWidth', { configurable: true, value: 390 });
      Object.defineProperty(box(), 'offsetWidth', { configurable: true, value: 256 });
      Object.defineProperty(box(), 'scrollHeight', { configurable: true, value: 300 });
      const resize = () => act(() => void view.dispatchEvent(new Event('resize')));
      resize();
      expect(box().style.top).toBe('126px');
      expect(box().style.left).toBe('126px');
      // The keyboard comes up under the caret.
      caretTop = 340;
      view.height = 400;
      resize();
      expect(box().style.top).toBe('34px');
      // No room for all of it on either side: the larger one, as high as it is.
      view.height = 500;
      caretTop = 200;
      resize();
      expect(box().style.top).toBe('226px');
      expect(box().style.maxHeight).toBe('266px');
    } finally {
      if (kept) Object.defineProperty(window, 'visualViewport', kept);
      else delete (window as unknown as Record<string, unknown>).visualViewport;
    }
  }, 20000);

  it('8: never has both lists open, and closes when the text loses the focus', async () => {
    await opened();
    const people = () => screen.queryByRole('listbox', { name: 'People to mention' }) === null;
    write('@Jor');
    await wait();
    expect(people()).toBe(false);
    write(' /h');
    await wait();
    expect(people()).toBe(true);
    expect(closed()).toBe(false);
    newLine();
    write('/h @Jor');
    await wait();
    expect(people()).toBe(false);
    expect(closed()).toBe(true);
    newLine();
    write('/');
    expect(closed()).toBe(false);
    act(() => textbox().blur());
    await wait(10);
    expect(closed()).toBe(true);
  }, 20000);
});
