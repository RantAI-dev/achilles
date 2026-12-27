// The toolbar, the link popover and the keys of the text, over the real session and the fake room.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Editor } from '@tiptap/core';
import { ALEX_ID, resetDemo } from '../../drive/__tests__/demoDriveHarness';
import { linkAddress } from '../linkAddress';
import { openScreen, type Screen } from './screenHarness';

const realOpen = window.open;
const width = window.innerWidth;
const setWidth = (value: number) =>
  (window as unknown as { happyDOM: { setViewport(size: { width: number }): void } }).happyDOM.setViewport({
    width: value,
  });

afterEach(() => {
  window.open = realOpen;
  setWidth(width);
  resetDemo();
});

const text = () => document.querySelector<HTMLElement>('[data-doc-screen] .ProseMirror')!;
const editor = () => (text() as unknown as { editor: Editor }).editor;
const toolbar = () => screen.getByRole('toolbar', { name: 'Text formatting' });
const tool = (name: string | RegExp) => within(toolbar()).getByRole('button', { name });
const select = (from: number, to = from) => act(() => void editor().commands.setTextSelection({ from, to }));
const focusText = () => act(() => editor().view.focus());
/** False when the key or the press was taken from the browser. */
const key = (target: Element, name: string, more: KeyboardEventInit = {}) => {
  let browserKeeps = true;
  act(() => {
    browserKeeps = fireEvent.keyDown(target, { key: name, ...more });
  });
  return browserKeeps;
};
const links = () => [...text().querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')]);

async function opened(options: Parameters<typeof openScreen>[0] = {}): Promise<Screen> {
  const doc = openScreen({ lines: ['Launch plan', 'Venue'], ...options });
  await screen.findByRole('button', { name: 'Editor options' });
  await waitFor(() => expect(doc.loads()).toBeGreaterThan(0));
  await doc.settle();
  return doc;
}

describe('the toolbar', () => {
  it('names every button, the groups in their order', async () => {
    await opened();
    expect(within(toolbar()).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
      'Undo',
      'Redo',
      'Block type: Text',
      'Bold',
      'Italic',
      'Underline',
      'Strikethrough',
      'Code',
      'Link',
      'Bulleted list',
      'Numbered list',
      'Checklist',
      'Quote',
      'Code block',
      'Divider',
      'Image',
      'Table',
    ]);
  }, 20000);

  it.each(['viewer', 'commenter'] as const)('is not there for a %s', async (role) => {
    await opened({ before: (h) => h.room.setRole(ALEX_ID, role) });
    expect(screen.queryByRole('toolbar') === null).toBe(true);
  }, 20000);

  it('changes the selection without taking the focus from the text', async () => {
    const doc = await opened();
    focusText();
    select(1, 7);
    expect(tool('Bold').getAttribute('aria-pressed')).toBe('false');
    await userEvent.click(tool('Bold'));
    expect(document.activeElement === text()).toBe(true);
    expect(tool('Bold').getAttribute('aria-pressed')).toBe('true');
    expect(text().querySelector('strong')?.textContent).toBe('Launch');
    expect(editor().state.selection.to).toBe(7);
    await doc.settle();
    await userEvent.click(tool('Undo'));
    expect(text().querySelector('strong') === null).toBe(true);
    await userEvent.click(tool('Redo'));
    expect(text().querySelector('strong')?.textContent).toBe('Launch');
  }, 20000);

  it.each([
    ['Bulleted list', 'ul > li'],
    ['Numbered list', 'ol > li'],
    ['Checklist', 'ul[data-type="taskList"] > li'],
    ['Quote', 'blockquote'],
    ['Code block', 'pre'],
    ['Divider', 'hr'],
  ])('%s', async (name, selector) => {
    await opened();
    select(1);
    await userEvent.click(tool(name));
    expect(text().querySelector(selector) !== null).toBe(true);
  }, 20000);

  it('offers three heading levels, and names a deeper one', async () => {
    await opened();
    select(1);
    await userEvent.click(tool('Block type: Text'));
    const items = await screen.findAllByRole('menuitemradio');
    expect(items.map((item) => item.textContent?.match(/^(Text|Heading \d)/)?.[0])).toEqual([
      'Text',
      'Heading 1',
      'Heading 2',
      'Heading 3',
    ]);
    await userEvent.click(items[2]);
    expect(text().querySelector('h2')?.textContent).toBe('Launch plan');
    expect(tool('Block type: Heading 2')).toBeTruthy();
    act(() => void editor().commands.setHeading({ level: 5 }));
    expect(tool('Block type: Heading 5')).toBeTruthy();
  }, 20000);

  it.each([
    ['Bulleted list', 0, 'ul'],
    ['Quote', 0, 'blockquote'],
  ])('sets the checked type again from the block menu, which lifts the block out of a %s', async (around, row, gone) => {
    await opened();
    select(1);
    await userEvent.click(tool(around));
    expect(text().querySelector(gone) === null).toBe(false);
    await userEvent.click(tool('Block type: Text'));
    await userEvent.click((await screen.findAllByRole('menuitemradio'))[row]);
    expect(text().querySelector(gone) === null).toBe(true);
    expect(text().querySelector('p')?.textContent).toBe('Launch plan');
  }, 20000);

  it('does nothing while the document cannot be edited', async () => {
    const doc = await opened();
    doc.h.room.nextUpdate({ refuse: 4400 });
    act(() => void editor().commands.insertContentAt(1, 'New '));
    await doc.settle();
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog') === null).toBe(true));
    for (const button of within(toolbar()).getAllByRole('button')) {
      expect(button.getAttribute('aria-disabled')).toBe('true');
    }
    const before = text().innerHTML;
    select(1, 4);
    await userEvent.click(tool('Bold'));
    await userEvent.click(tool('Divider'));
    await userEvent.click(tool('Block type: Text'));
    expect(screen.queryByRole('menu') === null).toBe(true);
    expect(text().innerHTML).toBe(before);
  }, 20000);

  it('has one tab stop, moves with the arrows, and hands the focus back to the text', async () => {
    await opened();
    const stops = () => within(toolbar()).getAllByRole('button').filter((b) => b.tabIndex === 0);
    expect(stops().map((b) => b.getAttribute('aria-label'))).toEqual(['Undo']);
    focusText();
    expect(key(text(), 'F10', { altKey: true })).toBe(false);
    expect(document.activeElement === tool('Undo')).toBe(true);
    key(document.activeElement!, 'ArrowRight');
    expect(document.activeElement === tool('Redo')).toBe(true);
    key(document.activeElement!, 'End');
    expect(document.activeElement === tool('Table')).toBe(true);
    key(document.activeElement!, 'ArrowRight');
    expect(document.activeElement === tool('Undo')).toBe(true);
    key(document.activeElement!, 'ArrowLeft');
    expect(stops().map((b) => b.getAttribute('aria-label'))).toEqual(['Table']);
    key(document.activeElement!, 'Home');
    key(document.activeElement!, 'Escape');
    expect(document.activeElement === text()).toBe(true);
  }, 20000);

  it('sits under the text on a phone', async () => {
    setWidth(390);
    await opened();
    expect(Boolean(text().compareDocumentPosition(toolbar()) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  }, 20000);
});

describe('the Tab key', () => {
  it('leaves the text outside a list', async () => {
    await opened();
    select(1);
    expect(key(text(), 'Tab')).toBe(true);
    expect(key(text(), 'Tab', { shiftKey: true })).toBe(true);
  }, 20000);

  it('indents in a list, and leaves after Escape', async () => {
    await opened();
    select(1, 16);
    act(() => void editor().commands.toggleBulletList());
    select(editor().state.doc.child(0).nodeSize - 4);
    expect(key(text(), 'Tab')).toBe(false);
    expect(text().querySelector('li li') !== null).toBe(true);
    key(text(), 'Escape');
    key(text(), 'Shift', { shiftKey: true });
    expect(key(text(), 'Tab', { shiftKey: true })).toBe(true);
    expect(text().querySelector('li li') !== null).toBe(true);
    expect(key(text(), 'Tab', { shiftKey: true })).toBe(false);
    expect(text().querySelector('li li') === null).toBe(true);
  }, 20000);
});

describe('a link', () => {
  const field = () => screen.getByRole('textbox', { name: 'Link address' });
  const openPopover = async () => {
    await userEvent.click(tool('Link'));
    await screen.findByRole('textbox', { name: 'Link address' });
  };

  it('completes a bare address and refuses what the document cannot hold', () => {
    expect(linkAddress(' example.org/plan ')).toBe('https://example.org/plan');
    expect(linkAddress('sarah@example.org')).toBe('mailto:sarah@example.org');
    expect(linkAddress('mailto:sarah@example.org')).toBe('mailto:sarah@example.org');
    expect(linkAddress('/workspace')).toBe('/workspace');
    expect(linkAddress('javascript:alert(1)')).toBe(null);
    expect(linkAddress('//example.org')).toBe(null);
    expect(linkAddress('next week')).toBe(null);
  });

  it('is saved with Enter, after an address that is refused', async () => {
    await opened();
    focusText();
    select(1, 7);
    await openPopover();
    await userEvent.type(field(), 'javascript:alert(1){Enter}');
    expect(screen.getByRole('alert').textContent).toContain('This address cannot be used');
    expect(links()).toEqual([]);
    await userEvent.clear(field());
    await userEvent.type(field(), 'example.org/plan{Enter}');
    expect(links()).toEqual([['Launch', 'https://example.org/plan']]);
    await waitFor(() => expect(document.activeElement === text()).toBe(true));
  }, 20000);

  it('becomes the text itself when nothing is selected', async () => {
    await opened();
    select(12);
    await openPopover();
    await userEvent.type(field(), 'example.org{Enter}');
    expect(links()).toEqual([['example.org', 'https://example.org']]);
  }, 20000);

  it('is opened, changed and removed from the popover', async () => {
    const calls: unknown[][] = [];
    window.open = ((...args: unknown[]) => (calls.push(args), null)) as typeof window.open;
    await opened();
    select(1, 7);
    act(() => void editor().commands.setLink({ href: 'https://example.org/plan' }));
    select(3);
    expect(tool('Link').getAttribute('aria-pressed')).toBe('true');
    await openPopover();
    expect((field() as HTMLInputElement).value).toBe('https://example.org/plan');
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(calls).toEqual([['https://example.org/plan', '_blank', 'noopener,noreferrer']]);
    await userEvent.clear(field());
    await userEvent.type(field(), 'example.org/dates{Enter}');
    expect(links()).toEqual([['Launch', 'https://example.org/dates']]);
    await openPopover();
    await userEvent.clear(field());
    await userEvent.type(field(), '{Enter}');
    expect(links()).toEqual([]);
    act(() => void editor().commands.setTextSelection({ from: 1, to: 7 }));
    act(() => void editor().commands.setLink({ href: 'https://example.org/plan' }));
    await openPopover();
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(links()).toEqual([]);
  }, 20000);

  it('opens with a modified click, and a plain click only places the caret', async () => {
    const calls: unknown[][] = [];
    window.open = ((...args: unknown[]) => (calls.push(args), null)) as typeof window.open;
    await opened();
    select(1, 7);
    act(() => void editor().commands.setLink({ href: 'https://example.org/plan' }));
    fireEvent.click(text().querySelector('a')!);
    expect(calls).toEqual([]);
    expect(fireEvent.click(text().querySelector('a')!, { ctrlKey: true })).toBe(false);
    expect(calls).toEqual([['https://example.org/plan', '_blank', 'noopener,noreferrer']]);
  }, 20000);
});
