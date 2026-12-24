import { describe, expect, it } from 'bun:test';
import { act, createEvent, fireEvent } from '@testing-library/react';
import type { DeckModel } from '../../model/deckModel';
import { EMU_PER_PX } from '../../stage/units';
import { mount, other, room, served, slidesOf } from './support';

type View = Awaited<ReturnType<typeof mount>>;

/** A text box at 100, 300 of the slide's CSS pixels. */
let boxId = '';
const withBox = (model: DeckModel) => {
  boxId = model.actions.addText('s1', [100 * EMU_PER_PX, 300 * EMU_PER_PX, 400 * EMU_PER_PX, 60 * EMU_PER_PX]) as string;
};
const textOf = (view: View) =>
  served(view.h, (model) => {
    const box = model.page('s1')!.elements.find((element) => element.id === boxId)!;
    return 'text' in box ? box.text.paragraphs.flatMap((paragraph) => paragraph.runs) : [];
  });
const words = (view: View) => textOf(view).map((run) => ('text' in run ? run.text : '')).join('');

const field = (view: View) => view.find('[data-text-layer] .ProseMirror');
/** Text put in as a paste is, which the test window can do. */
const put = async (view: View, node: Element, text: string) => {
  const clipboardData = { getData: (type: string) => (type === 'text/plain' ? text : ''), types: ['text/plain'], files: [], items: [] };
  await act(async () => void fireEvent.paste(node, { clipboardData }));
  await view.settle();
};
const openBox = async (view: View) => {
  // As a screen reader presses it: a pointer is tested against the drawn text, which has no size here.
  await act(async () => void fireEvent.click(view.box(boxId)));
  await act(async () => void view.key('Enter', {}, view.box(boxId)));
  await view.settle();
};
const button = async (view: View, name: string | RegExp) => {
  await act(async () => void fireEvent.click(view.getByRole('button', { name })));
  await view.settle();
};
const choose = async (view: View, role: string, name: string) => {
  const found = [...document.querySelectorAll<HTMLElement>(`[role="${role}"]`)].find((each) => each.textContent === name)!;
  // A press on the menu's own edge or scrollbar leaves the text open.
  await act(async () => void fireEvent.pointerDown(found.closest('[role="menu"]')!));
  await act(async () => void fireEvent.click(found));
  await view.settle();
};

describe('the text of a box', () => {
  it('opens with Enter or a double click, and Escape goes back to the box, then clears', async () => {
    const view = await mount(room(withBox));
    await openBox(view);
    await put(view, field(view), 'Plan');
    expect(words(view)).toBe('Plan');
    await act(async () => void fireEvent.keyDown(field(view), { key: 'Escape' }));
    expect(view.find('[data-text-layer]') === null).toBe(true);
    expect(view.box(boxId).getAttribute('aria-pressed')).toBe('true');
    act(() => void view.key('Escape', {}, view.box(boxId)));
    expect(view.box(boxId).getAttribute('aria-pressed')).toBe('false');
    await act(async () => void fireEvent.doubleClick(view.app(), { clientX: 150, clientY: 320 }));
    expect(field(view) === null).toBe(false);
  });

  it('closes on a click outside, which also does what it says', async () => {
    const view = await mount(room((model) => (slidesOf(2)(model), withBox(model))));
    await openBox(view);
    await act(async () => {
      fireEvent.pointerDown(view.options()[1]);
      fireEvent.click(view.options()[1]);
    });
    expect([view.open(), view.find('[data-text-layer]') === null]).toStrictEqual([2, true]);
  });

  it('stays open on a press in the box beside its letters, with the caret at the nearest place', async () => {
    const view = await mount(room(withBox));
    await openBox(view);
    await put(view, field(view), 'Plan');
    const asked: [number, number][] = [];
    const page = document as unknown as { caretPositionFromPoint?: (x: number, y: number) => unknown };
    page.caretPositionFromPoint = (x, y) => {
      asked.push([x, y]);
      return { offsetNode: field(view).querySelector('span')!.firstChild!, offset: 1 };
    };
    field(view).getBoundingClientRect = () => ({ left: 110, top: 320, right: 490, bottom: 340 }) as DOMRect;
    // The margin of the box as the text layer has it, and the slide seen through the hole of the overlay.
    const beside = [view.find('[data-text-body]'), view.find('[data-text-layer]').parentElement!];
    try {
      for (const target of beside) {
        const press = createEvent.pointerDown(target, { clientX: 105, clientY: 305, button: 0 });
        await act(async () => void fireEvent(target, press));
        expect([press.defaultPrevented, field(view) === null]).toStrictEqual([true, false]);
      }
    } finally {
      delete page.caretPositionFromPoint;
    }
    expect(asked).toStrictEqual([[111, 321], [111, 321]]);
    expect([getSelection()!.anchorNode?.textContent, getSelection()!.anchorOffset]).toStrictEqual(['Plan', 1]);
    await act(async () => void fireEvent.pointerDown(beside[1], { clientX: 50, clientY: 50, button: 0 }));
    expect(field(view) === null).toBe(true);
  });

  it('is formatted from the toolbar, which shows how it is', async () => {
    const view = await mount(room(withBox));
    expect(view.queryByRole('button', { name: 'Bold' }) === null).toBe(true);
    await openBox(view);
    await put(view, field(view), 'Plan');
    await act(async () => void fireEvent.keyDown(field(view), { key: 'a', ctrlKey: true }));
    for (const name of ['Bold', 'Italic', 'Underline', 'Strikethrough', 'Align right', 'Bulleted list']) await button(view, name);
    expect(view.getByRole('button', { name: 'Bold' }).getAttribute('aria-pressed')).toBe('true');
    await button(view, /^Font size/);
    await choose(view, 'menuitemradio', '36');
    await button(view, /^Font:/);
    await choose(view, 'menuitemradio', 'Georgia');
    await button(view, 'Text colour');
    await button(view, 'Accent 2');
    expect(textOf(view)[0]).toMatchObject({ style: { bold: true, italic: true, underline: true, strike: true, size: 3600, font: 'Georgia' } });
    expect(view.getByRole('button', { name: /^Font size/ }).textContent).toBe('36');
    expect(view.getByRole('button', { name: 'Bulleted list' }).getAttribute('aria-pressed')).toBe('true');
    expect(field(view) === null).toBe(false);
    await button(view, 'Clear formatting');
    expect(textOf(view)[0]).toMatchObject({ style: { bold: false } });
  });

  it('sets numbering, level, line spacing and a colour of one\'s own from the toolbar', async () => {
    const view = await mount(room(withBox));
    await openBox(view);
    await put(view, field(view), 'Plan');
    await act(async () => void fireEvent.keyDown(field(view), { key: 'a', ctrlKey: true }));
    const paragraph = () =>
      served(view.h, (model) => {
        const box = model.page('s1')!.elements.find((element) => element.id === boxId)!;
        return 'text' in box ? box.text.paragraphs[0] : null;
      })!;
    await button(view, 'Numbered list');
    expect(paragraph().sign).toBe('1.');
    await button(view, 'Increase level');
    expect(paragraph().style.level).toBe(1);
    await button(view, 'Decrease level');
    expect(paragraph().style.level).toBe(0);
    await button(view, /^Line spacing/);
    await choose(view, 'menuitemradio', '1.5');
    expect(paragraph().style.lineSpacing).toBe(150_000);

    await button(view, 'Text colour');
    const own = document.querySelector<HTMLInputElement>('input[type="color"]')!;
    const sent = () => view.h.room.joined().flatMap((conn) => conn.updates()).length;
    const before = sent();
    // Passing through the field with Tab chooses no colour.
    await act(async () => (own.focus(), own.blur()));
    await view.settle();
    expect(sent()).toBe(before);
    await act(async () => void fireEvent.change(own, { target: { value: '#112233' } }));
    await view.settle();
    expect(textOf(view)[0]).toMatchObject({ style: { color: { hex: '#112233' } } });
  });

  it('keeps the chosen words after a text colour, so that the next key types there', async () => {
    const view = await mount(room(withBox));
    await openBox(view);
    await put(view, field(view), 'Plan');
    await act(async () => void fireEvent.keyDown(field(view), { key: 'a', ctrlKey: true }));
    await button(view, 'Text colour');
    await button(view, 'Accent 2');
    expect(document.querySelector('[role="dialog"]') === null).toBe(true);
    expect(document.activeElement === field(view)).toBe(true);
    await put(view, document.activeElement!, 'Done');
    expect(words(view)).toBe('Done');
  });

  it('takes back and repeats typing with Ctrl+Z and Ctrl+Shift+Z inside the text', async () => {
    const view = await mount(room(withBox));
    await openBox(view);
    await put(view, field(view), 'Plan');
    await act(async () => void fireEvent.keyDown(field(view), { key: 'z', ctrlKey: true }));
    await view.settle();
    expect(words(view)).toBe('');
    await act(async () => void fireEvent.keyDown(field(view), { key: 'Z', keyCode: 90, ctrlKey: true, shiftKey: true }));
    await view.settle();
    expect([words(view), field(view) === null]).toStrictEqual(['Plan', false]);
  });

  it('takes a link, and says what an address has to be', async () => {
    const view = await mount(room(withBox));
    await openBox(view);
    await put(view, field(view), 'Plan');
    await act(async () => void fireEvent.keyDown(field(view), { key: 'a', ctrlKey: true }));
    await button(view, 'Link');
    const address = () => document.querySelector<HTMLInputElement>('[aria-label="Link address"]')!;
    const save = async (typed: string) => {
      await act(async () => void fireEvent.change(address(), { target: { value: typed } }));
      await act(async () => void fireEvent.submit(address().form!));
      await view.settle();
    };
    await act(async () => void fireEvent.pointerDown(address()));
    await save('not an address');
    expect(document.querySelector('[role="alert"]')!.textContent).toContain('web address');
    await save('example.org');
    expect(textOf(view)[0]).toMatchObject({ link: { href: 'https://example.org' } });
  });

  it('opens again with its caret when a step in it is undone', async () => {
    const view = await mount(room(withBox));
    await openBox(view);
    await put(view, field(view), 'Plan');
    await act(async () => void fireEvent.keyDown(field(view), { key: 'Escape' }));
    await act(async () => void view.key('z', { ctrlKey: true }, view.box(boxId)));
    await view.settle();
    expect(words(view)).toBe('');
    expect(field(view) === null).toBe(false);
  });

  it('keeps the keys on the screen when an undone step takes the box whose text is open', async () => {
    const view = await mount(room(withBox));
    await act(async () => void fireEvent.click(view.box(boxId)));
    await act(async () => void view.key('d', { ctrlKey: true }, view.box(boxId)));
    await view.settle();
    const boxesShown = () => [...view.container.querySelectorAll<HTMLElement>('[role="application"] button[data-id]')];
    const before = boxesShown().length;
    const copy = boxesShown().at(-1)!;
    await act(async () => void fireEvent.click(copy));
    await act(async () => void view.key('Enter', {}, copy));
    await view.settle();
    await act(async () => field(view).focus());
    await act(async () => void view.key('z', { ctrlKey: true }, field(view)));
    await view.settle();
    expect([boxesShown().length, view.container.contains(document.activeElement)]).toStrictEqual([before - 1, true]);
    await act(async () => void view.key('y', { ctrlKey: true }));
    await view.settle();
    expect(boxesShown()).toHaveLength(before);
  });

  it.each([
    ['box', (model: DeckModel) => void model.actions.remove('s1', [boxId])],
    ['slide', (model: DeckModel) => void model.actions.deleteSlides(['s1'])],
  ])('is shown to copy when its %s goes away while a person types', async (_, take) => {
    const view = await mount(room(withBox));
    const bea = await other(view.h);
    await openBox(view);
    view.h.room.holdAcks();
    await put(view, field(view), 'Half a sentence');
    await bea.does(take);
    await view.settle();
    expect(document.querySelector<HTMLTextAreaElement>('[aria-label="The text you typed"]')!.value).toBe('Half a sentence');
  });
});

describe('the notes', () => {
  it('are typed under the slide with the same editor', async () => {
    const view = await mount(room(withBox));
    await button(view, 'Edit speaker notes');
    await put(view, view.find('[data-notes] .ProseMirror'), 'Say hello');
    expect(served(view.h, (model) => JSON.stringify(model.notes('s1')))).toContain('Say hello');
  });

  it('stay open on a press under their letters, with the caret at the nearest place', async () => {
    const view = await mount(room(withBox));
    await button(view, 'Edit speaker notes');
    const typed = view.find('[data-notes] .ProseMirror');
    await put(view, typed, 'Say hello');
    const page = document as unknown as { caretPositionFromPoint?: (x: number, y: number) => unknown };
    page.caretPositionFromPoint = () => ({ offsetNode: typed.querySelector('span')!.firstChild!, offset: 3 });
    const press = createEvent.pointerDown(view.find('[data-notes]'), { clientX: 200, clientY: 500, button: 0 });
    try {
      await act(async () => {
        fireEvent(view.find('[data-notes]'), press);
        fireEvent.click(view.find('[data-notes]'));
      });
    } finally {
      delete page.caretPositionFromPoint;
    }
    // The same editor, neither closed nor opened again.
    expect([press.defaultPrevented, view.find('[data-notes] .ProseMirror') === typed]).toStrictEqual([true, true]);
    expect(getSelection()!.anchorOffset).toBe(3);
  });

  it('close on a press in the slide', async () => {
    const view = await mount(room(withBox));
    await button(view, 'Edit speaker notes');
    await act(async () => void fireEvent.pointerDown(view.app(), { clientX: 50, clientY: 50, button: 0 }));
    expect(view.find('.ProseMirror') === null).toBe(true);
  });

  it('close for printing with Ctrl+P, as with the button', async () => {
    const view = await mount(room(withBox));
    await openBox(view);
    await act(async () => void view.key('p', { ctrlKey: true }, field(view)));
    await view.settle();
    expect([view.find('.ProseMirror') === null, document.querySelectorAll('[data-print-page]').length > 0]).toStrictEqual([true, true]);
  });

  it('that have text are read by a reader', async () => {
    const view = await mount(room(withBox));
    await button(view, 'Edit speaker notes');
    await put(view, view.find('[data-notes] .ProseMirror'), 'Say hello');
    await act(async () => view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    expect([view.find('[data-notes]').textContent, view.find('.ProseMirror') === null]).toStrictEqual(['Say hello', true]);
  });

  it('are read as paragraphs by a reader, who has only what looks in the toolbar', async () => {
    const h = room(withBox);
    h.room.setRole('ada', 'viewer');
    const view = await mount(h);
    expect(view.find('[data-notes]').textContent).toBe('No notes for this slide.');
    expect(view.getByRole('toolbar').getAttribute('aria-label')).toBe('Slide view');
    expect(view.queryByRole('button', { name: 'Undo' }) === null).toBe(true);
    expect(view.queryByRole('button', { name: 'Edit speaker notes' }) === null).toBe(true);
  });
});
