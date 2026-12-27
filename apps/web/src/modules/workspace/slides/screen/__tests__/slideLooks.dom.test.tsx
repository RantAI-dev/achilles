// The look of the chosen slides and of the deck, from the toolbar while no box is chosen.
import { describe, expect, it } from 'bun:test';
import { act, fireEvent, screen } from '@testing-library/react';
import type { DeckModel } from '../../model/deckModel';
import { THEMES } from '../looks/themes';
import { mount, room, served, slideIds, slidesOf, viewOf } from './support';

type View = Awaited<ReturnType<typeof mount>>;

const opened = async (more: (model: DeckModel) => void = () => {}) => mount(room((model) => (slidesOf(3)(model), more(model))));

const backgrounds = (view: View) =>
  served(view.h, (model) => model.slides().map((slide) => model.page(slide.id)!.background)).map((fill) => (fill.type === 'solid' ? fill.color.hex : fill.type));
const layouts = (view: View) => served(view.h, (model) => model.slides().map((slide) => slide.layout));
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const none = (name: string | RegExp) => screen.queryByRole('button', { name }) === null;
async function press(view: View, name: string | RegExp) {
  await act(async () => void fireEvent.click(button(name)));
  await view.settle();
}
/** Slides 1 and 2 of the strip. */
async function chooseTwo(view: View) {
  await act(async () => void fireEvent.click(view.options()[1]));
  await act(async () => void fireEvent.click(view.options()[0], { shiftKey: true }));
  await view.settle();
}

describe('the look of the chosen slides', () => {
  it('is offered while no box is chosen, and not to a reader', async () => {
    const view = await opened();
    expect([none(/^Background/), none('Layout')]).toStrictEqual([false, false]);
    await act(async () => void fireEvent.click(view.box('title')));
    expect([none(/^Background/), none('Layout')]).toStrictEqual([true, true]);
    await act(async () => void fireEvent.keyDown(view.app(), { key: 'Escape' }));
    await act(async () => view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    expect([none(/^Background/), none('Layout')]).toStrictEqual([true, true]);
  });

  it('takes a background for all of them as one step, goes back to the theme, and spreads to all slides', async () => {
    const view = await opened();
    await chooseTwo(view);
    await press(view, 'Background');
    await press(view, 'Accent 1, lighter 80%');
    const [first, second, third] = backgrounds(view);
    expect([first === second, third]).toStrictEqual([true, '#ffffff']);
    expect(first).not.toBe('#ffffff');
    // The menu closes after each choice.
    await press(view, 'Background');
    await press(view, 'Reset to theme');
    expect(backgrounds(view)).toStrictEqual(['#ffffff', '#ffffff', '#ffffff']);
    await press(view, 'Background');
    await press(view, 'Accent 2');
    await press(view, 'Background');
    await press(view, 'Use for all slides');
    expect(backgrounds(view)).toStrictEqual(['#c2410c', '#c2410c', '#c2410c']);
    await press(view, 'Undo');
    expect(backgrounds(view)).toStrictEqual(['#c2410c', '#c2410c', '#ffffff']);
    await act(async () => void fireEvent.click(view.options()[2]));
    await view.settle();
    expect(none('Background: mixed')).toBe(true);
    await act(async () => void fireEvent.click(view.options()[0], { shiftKey: true }));
    await view.settle();
    expect(none('Background: mixed')).toBe(false);
  });

  it('shows a gradient that is there, and lets a colour replace it', async () => {
    const stops = [[0, { c: 'accent1' }], [100_000, { c: 'lt1' }]] as const;
    const view = await opened((model) => void model.actions.setBackground(['s1'], { type: 'gradient', angle: 5_400_000, stops }));
    await press(view, 'Background');
    const shown = document.querySelector<HTMLElement>('[data-gradient]')!;
    expect(shown.getAttribute('aria-label')).toBe('Gradient');
    expect(shown.style.backgroundImage).toBe('linear-gradient(180deg, #2563eb 0%, #ffffff 100%)');
    await press(view, 'Accent 3');
    expect(backgrounds(view)[0]).toBe('#15803d');
  });

  it('takes another layout, the present one marked', async () => {
    const view = await opened();
    await chooseTwo(view);
    await press(view, 'Layout');
    const items = () => screen.getAllByRole('menuitemradio');
    // The two chosen slides have different layouts.
    expect(items().filter((item) => item.getAttribute('aria-checked') === 'true')).toHaveLength(0);
    const third = layouts(view)[2];
    await act(async () => void fireEvent.click(screen.getByRole('menuitemradio', { name: 'Title only' })));
    await view.settle();
    expect(layouts(view)).toStrictEqual(['l5', 'l5', third]);
    expect(slideIds(view.h)).toHaveLength(3);
    await press(view, 'Layout');
    expect(screen.getByRole('menuitemradio', { name: 'Title only' }).getAttribute('aria-checked')).toBe('true');
  });

  it('shows the places of each layout in its picture', async () => {
    const back = viewOf(9);
    try {
      const view = await opened();
      await press(view, 'Layout');
      const places = (name: string) => screen.getByRole('menuitemradio', { name }).querySelectorAll('[data-prompt]').length;
      const [none, title, two] = ['Blank', 'Title only', 'Two contents'].map(places);
      expect([none < title, title < two]).toStrictEqual([true, true]);
    } finally {
      back();
    }
  });

  it('takes a theme as one step, the present one marked', async () => {
    const view = await opened();
    const theme = () => served(view.h, (model) => model.theme('s1')!);
    const marked = () => screen.getAllByRole('menuitemradio').filter((item) => item.getAttribute('aria-checked') === 'true').map((item) => item.textContent);
    await press(view, 'Theme');
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(THEMES.length);
    expect(marked()).toStrictEqual(['AaPlain']);
    const dark = THEMES.find((each) => each.name === 'Night')!;
    await act(async () => void fireEvent.click(screen.getByRole('menuitemradio', { name: 'Night' })));
    await view.settle();
    expect([theme().name, theme().palette.colors, theme().fonts]).toStrictEqual(['Night', dark.colors, dark.fonts]);
    await press(view, 'Theme');
    expect(marked()).toStrictEqual(['AaNight']);
    await act(async () => void fireEvent.keyDown(document.activeElement!, { key: 'Escape' }));
    await press(view, 'Undo');
    expect(theme().palette.colors).toStrictEqual(THEMES[0].colors);
  });

  it('takes another page size, and the boxes keep their place', async () => {
    const view = await opened();
    const size = () => served(view.h, (model) => model.size);
    const frames = () => served(view.h, (model) => model.page('s1')!.elements.map((box) => box.frame));
    const before = frames();
    await press(view, 'Page size');
    expect(screen.getByRole('menuitemradio', { name: '16:9 widescreen' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('menu').textContent).toContain('Boxes keep their place');
    await act(async () => void fireEvent.click(screen.getByRole('menuitemradio', { name: '4:3 standard' })));
    await view.settle();
    expect([size(), frames()]).toStrictEqual([[9_144_000, 6_858_000], before]);
  });

  it('is not written by a menu that was open when the right went', async () => {
    const view = await opened();
    await press(view, 'Background');
    const swatch = button('Accent 2');
    await act(async () => view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    await act(async () => void fireEvent.click(screen.queryByRole('button', { name: 'Accent 2' }) ?? swatch));
    await view.settle();
    expect([backgrounds(view)[0], view.session.getSnapshot().unsent]).toStrictEqual(['#ffffff', 0]);
  });
});
