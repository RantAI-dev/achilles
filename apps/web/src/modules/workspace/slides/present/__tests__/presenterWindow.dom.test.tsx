import { afterEach, beforeEach, describe, expect, it, jest, setSystemTime } from 'bun:test';
import { act, fireEvent, screen, within } from '@testing-library/react';
import { Window as OtherWindow } from 'happy-dom';
import { paragraph } from '../../stage/__tests__/slideFixtures';
import { blank, mount, onScreen, press } from './showHarness';

interface Opened {
  win: Window;
  focused: number;
}

const { open } = window;
let opened: Opened[] = [];
let blocked = false;

const settings = (window as unknown as { happyDOM: { settings: { disableCSSFileLoading: boolean; handleDisabledFileLoadingAsSuccess: boolean } } }).happyDOM
  .settings;
const loading = { ...settings };

beforeEach(() => {
  opened = [];
  blocked = false;
  Object.assign(settings, { disableCSSFileLoading: true, handleDisabledFileLoadingAsSuccess: true });
  window.open = (() => {
    if (blocked) return null;
    const win = new OtherWindow({ width: 1000, height: 700, settings }) as unknown as Window;
    const entry = { win, focused: 0 };
    let closed = false;
    Object.defineProperty(win, 'closed', { configurable: true, get: () => closed });
    win.close = () => void (closed = true);
    win.focus = () => void (entry.focused += 1);
    opened.push(entry);
    return win;
  }) as typeof window.open;
});
afterEach(() => {
  window.open = open;
  Object.assign(settings, loading);
  jest.useRealTimers();
  setSystemTime();
  document.head.querySelectorAll('[data-probe]').forEach((node) => node.remove());
  document.documentElement.className = '';
  document.documentElement.removeAttribute('data-density');
  document.adoptedStyleSheets = [];
});

const button = () => screen.getByRole('button', { name: "Presenter's window" });
const popup = () => opened[opened.length - 1].win;
const inPopup = () => within(popup().document.body);
const shownThere = () => inPopup().queryAllByRole('group', { name: /^Slide \d/ }).map((node) => node.getAttribute('aria-label'));
const click = (name: string) => fireEvent.click(inPopup().getByRole('button', { name }));
const text = () => popup().document.body.textContent ?? '';
const delivered = () => act(() => new Promise<void>((done) => setTimeout(done, 0)));

describe("the presenter's window", () => {
  it('opens within the click, and shows the slide, the next one, the notes and the place', () => {
    mount();
    // Seen while the click is still on its way: a browser blocks a window that is opened later.
    let during = 0;
    window.addEventListener('click', () => (during = opened.length), { once: true });
    fireEvent.click(button());
    expect([during, opened.length]).toStrictEqual([1, 1]);
    expect(popup().document.title).toBe('Quarterly review (Presenter)');
    expect(shownThere()).toEqual(['Slide 1, Welcome', 'Slide 2, Agenda']);
    expect(text()).toContain('Say hello to everyone');
    expect(text()).toContain('1 / 4');
  });

  it('opens by S, and steps both windows from either', () => {
    const { ends } = mount();
    press('s');
    expect(opened).toHaveLength(1);
    click('Next slide');
    expect([onScreen(), shownThere()]).toEqual([['Slide 2, Agenda'], ['Slide 2, Agenda', 'Slide 4, Thanks']]);
    press('ArrowRight', {}, popup().document.body);
    expect(onScreen()).toEqual(['Slide 4, Thanks']);
    expect(text()).toContain('End of the show');
    click('Previous slide');
    expect(onScreen()).toEqual(['Slide 2, Agenda']);
    press('b', {}, popup().document.body);
    expect(blank()).toBe('black');
    expect(text()).toContain('The audience sees a black screen.');
    press('Escape', {}, popup().document.body);
    expect(ends.calls).toStrictEqual([undefined]);
  });

  it('leaves the focus where it is on a press of a button, or Space would repeat it', () => {
    mount();
    press('s');
    for (const name of ['Previous slide', 'Next slide', 'Pause timer', 'Restart timer', 'Larger notes']) {
      expect([name, fireEvent.pointerDown(inPopup().getByRole('button', { name }))]).toStrictEqual([name, false]);
    }
    // The notes stay free to be marked.
    expect(fireEvent.pointerDown(inPopup().getByText('Say hello to everyone'))).toBe(true);
  });

  it('says the end where no slide comes', () => {
    mount({ start: 's4' });
    press('s');
    expect([shownThere(), text().includes('End of the show')]).toEqual([['Slide 4, Thanks'], true]);
    click('Next slide');
    expect([shownThere(), text().includes('End of the show'), text().includes('Say hello')]).toEqual([[], true, false]);
  });

  it('is brought to the front instead of opened twice', () => {
    mount();
    press('s');
    fireEvent.click(button());
    press('s', {}, popup().document.body);
    expect([opened.length, opened[0].focused]).toEqual([1, 2]);
  });

  it('may be closed by the person while the show goes on', () => {
    jest.useFakeTimers();
    const { ends } = mount();
    press('s');
    popup().close();
    act(() => void jest.advanceTimersByTime(500));
    press('ArrowRight');
    expect([onScreen(), ends.calls]).toStrictEqual([['Slide 2, Agenda'], []]);
    press('s');
    expect([opened.length, shownThere()[0]]).toEqual([2, 'Slide 2, Agenda']);
  });

  it('closes with the show, and with the page of the app', () => {
    const view = mount();
    press('s');
    act(() => void window.dispatchEvent(new Event('pagehide')));
    expect(popup().closed).toBe(true);
    press('s');
    expect(popup().closed).toBe(false);
    view.unmount();
    expect(popup().closed).toBe(true);
  });

  it('does not take the loss of full screen at its opening for the end', async () => {
    let full: Element | null = null;
    const put = (key: string, value: PropertyDescriptor) => Object.defineProperty(document, key, { configurable: true, ...value });
    put('fullscreenEnabled', { get: () => true });
    put('fullscreenElement', { get: () => full });
    put('exitFullscreen', { value: async () => {} });
    Object.defineProperty(document.documentElement, 'requestFullscreen', {
      configurable: true,
      value: async () => {
        full = document.documentElement;
        document.dispatchEvent(new Event('fullscreenchange'));
      },
    });
    const { ends } = mount();
    await act(async () => {});
    press('s');
    full = null;
    act(() => void document.dispatchEvent(new Event('fullscreenchange')));
    expect(ends.calls).toStrictEqual([]);
    for (const key of ['fullscreenEnabled', 'fullscreenElement', 'exitFullscreen']) Reflect.deleteProperty(document, key);
    Reflect.deleteProperty(document.documentElement, 'requestFullscreen');
  });
});

describe('the look of the second window', () => {
  const style = (css: string) => {
    const node = document.head.appendChild(document.createElement('style'));
    node.dataset.probe = '';
    node.textContent = css;
    return node;
  };
  const colorThere = (name: string) => {
    const node = popup().document.body.appendChild(popup().document.createElement('p'));
    node.className = name;
    const { color } = popup().getComputedStyle(node);
    node.remove();
    return color;
  };

  it('is that of the app, also as it changes', async () => {
    const first = style('.first { color: rgb(1, 2, 3) }');
    // Of two rules that weigh the same, the later sheet wins there as here.
    style('.order { color: rgb(10, 0, 0) }');
    style('.order { color: rgb(20, 0, 0) }');
    const link = document.head.appendChild(document.createElement('link'));
    link.dataset.probe = '';
    link.rel = 'stylesheet';
    link.setAttribute('href', '/assets/app.css');
    const adopted = new CSSStyleSheet();
    adopted.replaceSync('.adopted { color: rgb(4, 5, 6) }');
    document.adoptedStyleSheets = [adopted];
    document.documentElement.classList.add('light');
    mount();
    press('s');
    const root = popup().document.documentElement;
    expect([colorThere('first'), colorThere('adopted'), root.className]).toEqual(['rgb(1, 2, 3)', 'rgb(4, 5, 6)', 'light']);
    expect(popup().document.querySelector('link')?.getAttribute('href')).toBe('http://localhost/assets/app.css');
    expect(colorThere('order')).toBe('rgb(20, 0, 0)');

    const second = style('.second { color: rgb(7, 8, 9) }');
    first.textContent = '.first { color: rgb(9, 9, 9) }';
    document.documentElement.className = 'dark';
    document.documentElement.setAttribute('data-density', 'compact');
    await delivered();
    expect([colorThere('second'), colorThere('first'), root.className, root.getAttribute('data-density')]).toEqual([
      'rgb(7, 8, 9)',
      'rgb(9, 9, 9)',
      'dark',
      'compact',
    ]);
    style('.order { color: rgb(30, 0, 0) }');
    await delivered();
    expect(colorThere('order')).toBe('rgb(30, 0, 0)');

    second.remove();
    link.remove();
    document.documentElement.removeAttribute('data-density');
    await delivered();
    expect([colorThere('second') === 'rgb(7, 8, 9)', popup().document.querySelector('link') === null, root.hasAttribute('data-density')]).toEqual([
      false,
      true,
      false,
    ]);
  });
});

describe('notes, clock and timer', () => {
  const size = () => inPopup().getByText('Say hello to everyone').style.fontSize;

  it('draws the notes in the size the person chose, in the colours of the theme', () => {
    mount({ notes: () => [paragraph('Say hello to everyone')] });
    press('s');
    expect(size()).toBe('18px');
    click('Larger notes');
    expect(size()).toBe('24px');
    click('Smaller notes');
    click('Smaller notes');
    expect(size()).toBe('14px');
    expect(inPopup().getByRole('button', { name: 'Smaller notes' })).toHaveProperty('disabled', true);
    const paper = inPopup().getByText('Say hello to everyone').closest('[data-notes]')!;
    for (const name of ['bg-background', 'text-foreground', '[&_*]:text-foreground!', '[&_*]:bg-transparent!']) expect(paper.classList.contains(name)).toBe(true);
  });

  it('says when a slide has no notes', () => {
    mount({ notes: () => [] });
    press('s');
    expect(text()).toContain('No notes for this slide.');
  });

  it('keeps a clock, and a timer that pauses and starts again', () => {
    jest.useFakeTimers();
    const at = new Date('2026-12-23T09:30:00');
    setSystemTime(at);
    mount();
    press('s');
    const clock = () => popup().document.querySelector('[data-clock]')!.textContent;
    const timer = () => popup().document.querySelector('[data-timer]')!.textContent;
    const pass = (ms: number) => act(() => void jest.advanceTimersByTime(ms));
    expect([clock(), timer()]).toEqual([at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), '00:00']);
    pass(65_000);
    expect(timer()).toBe('01:05');
    click('Pause timer');
    pass(10_000);
    expect(timer()).toBe('01:05');
    click('Resume timer');
    pass(5_000);
    expect(timer()).toBe('01:10');
    // It is the timer of the show, not of the window.
    popup().close();
    pass(2_000);
    press('s');
    expect(timer()).toBe('01:12');
    click('Restart timer');
    pass(1_000);
    expect(timer()).toBe('00:01');
  });
});

describe('a browser that blocks the window', () => {
  const notes = () => screen.queryByText('Say hello to everyone') !== null;
  const message = "The browser blocked the presenter's window.";

  it('says so, and shows the notes here only on a button', () => {
    blocked = true;
    mount();
    press('s');
    expect([screen.queryByText(message) !== null, notes()]).toEqual([true, false]);
    fireEvent.click(screen.getByRole('button', { name: 'Show notes here' }));
    expect([screen.queryByText(message) === null, notes()]).toEqual([true, true]);
    fireEvent.click(screen.getByText('Say hello to everyone'));
    fireEvent.click(screen.getByRole('button', { name: 'Larger notes' }));
    expect(onScreen()).toEqual(['Slide 1, Welcome']);
    fireEvent.click(screen.getByRole('button', { name: 'Hide notes' }));
    expect(notes()).toBe(false);
  });

  it('takes the notes off this screen once the window does open', () => {
    blocked = true;
    mount();
    press('s');
    fireEvent.click(screen.getByRole('button', { name: 'Show notes here' }));
    blocked = false;
    press('s');
    expect([notes(), text().includes('Say hello')]).toEqual([false, true]);
  });

  it('may be waved away', () => {
    blocked = true;
    mount();
    fireEvent.click(button());
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect([screen.queryByText(message) === null, notes()]).toEqual([true, false]);
  });
});
