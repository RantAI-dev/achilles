import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Page, Picture } from '../../deck';
import type { ImageUrl } from '../../stage/pictures';
import { image, page, shape, textBox } from '../../stage/__tests__/slideFixtures';
import { PrintDeck, type PrintDeckProps } from '../PrintDeck';

interface Printed {
  title: string;
  pages: string[];
  style: string;
}

class FakeImage {
  static made: FakeImage[] = [];
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  src = '';
  constructor() {
    FakeImage.made.push(this);
  }
}

const RealImage = window.Image;
const { print, matchMedia } = window;
let printed: Printed[] = [];
let fontsReady: () => void = () => {};

beforeEach(() => {
  jest.useFakeTimers();
  FakeImage.made = [];
  printed = [];
  globalThis.Image = FakeImage as unknown as typeof Image;
  const ready = new Promise<void>((resolve) => (fontsReady = resolve));
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready } });
  window.print = () => {
    printed.push({
      title: document.title,
      pages: [...document.querySelectorAll('[data-print-page] [aria-label^="Slide "]')].map((node) => node.getAttribute('aria-label')!),
      style: document.querySelector('[data-print-list] style')?.textContent ?? '',
    });
  };
  document.title = 'Achilles';
});
afterEach(() => {
  jest.useRealTimers();
  globalThis.Image = RealImage;
  Reflect.deleteProperty(document, 'fonts');
  window.print = print;
  window.matchMedia = matchMedia;
});

const deck = (count: number, hidden: number[] = []) =>
  Array.from({ length: count }, (_, i) => ({ id: `s${i + 1}`, name: `Part ${i + 1}`, hidden: hidden.includes(i + 1) }));
const picture = (id: string): Picture => ({ id, src: `asset:${id}`, width: 40, height: 20 });
const pageOf =
  (pictures: Record<string, Picture> = {}) =>
  (id: string): Page => {
    const number = Number(id.slice(1));
    const elements = [shape(`${id}-t`, { text: textBox(`Part ${number}`) }), ...(pictures[id] ? [image(`${id}-i`, { image: pictures[id] })] : [])];
    return page(elements, { id, name: `Part ${number}`, number });
  };
const loaded: ImageUrl = (wanted) => ({ url: `blob:${wanted.id}` });

function mount(over: Partial<PrintDeckProps> = {}) {
  const done = { calls: 0 };
  const props: PrintDeckProps = { slides: deck(3), page: pageOf(), imageUrl: loaded, title: 'Quarterly review', onDone: () => void (done.calls += 1), ...over };
  const view = render(<PrintDeck {...props} />);
  return { ...view, done, change: (next: Partial<PrintDeckProps>) => view.rerender(<PrintDeck {...Object.assign(props, next)} />) };
}

const pass = async (ms = 0) => {
  await act(async () => {});
  act(() => void jest.advanceTimersByTime(ms));
  await act(async () => {});
};
/** Lets every part of the list be drawn and the fonts arrive. */
const fill = async () => {
  for (let i = 0; i < 20; i++) await pass(1);
  fontsReady();
  await pass(1);
  await pass(1);
};
const list = () => document.querySelector('[data-print-list]');
const settle = async (images: FakeImage[], how: 'onload' | 'onerror' = 'onload') => {
  act(() => images.forEach((made) => made[how]?.()));
  await pass(1);
  await pass(1);
};
const gone = () => [list() === null, document.title, screen.queryByRole('dialog') === null];

describe('what goes on paper', () => {
  it('is a page for each slide that is not hidden, of the size of the deck', async () => {
    mount({ slides: deck(3, [2]) });
    await fill();
    expect(printed).toHaveLength(1);
    expect(printed[0].pages).toEqual(['Slide 1, Part 1', 'Slide 3, Part 3']);
    const { style } = printed[0];
    expect(style).toContain('@page { size: 10in 5.625in; margin: 0 }');
    expect(style).toContain('body > :not([data-print-list]) { display: none !important }');
    expect(style).toContain('print-color-adjust: exact');
    // A dark theme of the app must not darken the paper.
    expect(style).toContain('color-scheme: light !important');
    expect(style).toContain('[data-print-page] + [data-print-page] { break-before: page }');
    const sheets = [...document.querySelectorAll<HTMLElement>('[data-print-page]')];
    expect(sheets.map((sheet) => [sheet.style.width, sheet.style.height, sheet.style.overflow])).toEqual([
      ['10in', '5.625in', 'hidden'],
      ['10in', '5.625in', 'hidden'],
    ]);
    expect(list()!.parentElement === document.body).toBe(true);
  });

  it('holds hidden slides too when asked', async () => {
    mount({ slides: deck(3, [2]), hidden: true });
    await fill();
    expect(printed[0].pages).toEqual(['Slide 1, Part 1', 'Slide 2, Part 2', 'Slide 3, Part 3']);
  });

  it('is named after the deck, and all of it is gone afterwards', async () => {
    const { done } = mount();
    await fill();
    expect([printed[0].title, list() !== null]).toEqual(['Quarterly review', true]);
    act(() => void window.dispatchEvent(new Event('afterprint')));
    expect([...gone(), done.calls]).toEqual([true, 'Achilles', true, 1]);
  });
});

describe('the wait before the print', () => {
  it('fills the list in parts, says how far it is and can be stopped', async () => {
    const { done } = mount({ slides: deck(23) });
    const sheets = () => document.querySelectorAll('[data-print-page]').length;
    const first = sheets();
    expect(first).toBeLessThan(23);
    expect(screen.getByRole('dialog').textContent).toContain(`Slide ${first} of 23`);
    await pass(1);
    expect(sheets()).toBeGreaterThan(first);
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await fill();
    expect([...gone(), done.calls, printed.length]).toEqual([true, 'Achilles', true, 1, 0]);
  });

  it('reads each slide once, and draws none again for a later part', async () => {
    const reads = new Map<string, number>();
    let looks = 0;
    const read = (id: string): Page => {
      reads.set(id, (reads.get(id) ?? 0) + 1);
      const made = pageOf()(id);
      if (id !== 's1') return made;
      const { elements } = made;
      // The stage of the first slide looks at them whenever it is drawn.
      return Object.defineProperty(made, 'elements', { get: () => ((looks += 1), elements) });
    };
    mount({ slides: deck(23), page: read });
    const first = looks;
    await fill();
    expect([printed[0].pages.length, reads.size, Math.max(...reads.values()), looks]).toEqual([23, 23, 1, first]);
  });

  it('is not stopped by a press beside the dialog', async () => {
    const { done } = mount({ slides: deck(23) });
    await pass(1);
    const beside = document.querySelector('[role="presentation"]') ?? document.body;
    fireEvent.pointerDown(beside, { pointerType: 'mouse', button: 0 });
    fireEvent.mouseDown(beside, { button: 0 });
    fireEvent.click(beside, { button: 0 });
    await pass(1);
    expect([screen.queryByRole('dialog') !== null, done.calls]).toEqual([true, 0]);
  });

  it('is over when every picture has loaded and the fonts are ready', async () => {
    mount({ page: pageOf({ s1: picture('a'), s3: picture('b') }) });
    for (let i = 0; i < 5; i++) await pass(1);
    expect(FakeImage.made.map((made) => made.src)).toEqual(['blob:a', 'blob:b']);
    await settle(FakeImage.made);
    expect(printed).toHaveLength(0);
    fontsReady();
    await pass(1);
    await pass(1);
    expect(printed).toHaveLength(1);
  });

  it('waits for a picture that is still being looked up', async () => {
    const view = mount({ page: pageOf({ s1: picture('a') }), imageUrl: () => 'loading' });
    await fill();
    expect(printed).toHaveLength(0);
    view.change({ imageUrl: loaded });
    await pass(1);
    await settle(FakeImage.made);
    expect(printed).toHaveLength(1);
  });

  it('prints a picture whose address the same function gives only later', async () => {
    let known = false;
    const imageUrl: ImageUrl = (wanted) => (known ? loaded(wanted) : 'loading');
    const drawn = () => document.querySelector('[data-print-list]')!.innerHTML.includes('blob:a');
    const view = mount({ page: pageOf({ s1: picture('a') }), imageUrl });
    await fill();
    expect([printed.length, drawn()]).toEqual([0, false]);
    known = true;
    view.change({});
    await pass(1);
    await settle(FakeImage.made);
    expect([printed.length, drawn()]).toEqual([1, true]);
  });

  it('says how many pictures are missing, and prints only on a yes', async () => {
    mount({ page: pageOf({ s1: picture('a'), s2: picture('b'), s3: picture('c') }), imageUrl: (wanted) => (wanted.id === 'c' ? 'failed' : loaded(wanted)) });
    await fill();
    await settle([FakeImage.made[0]], 'onerror');
    await settle([FakeImage.made[1]]);
    expect(screen.getByRole('dialog').textContent).toContain('2 pictures are missing.');
    expect(printed).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Print anyway' }));
    await pass(1);
    expect(printed).toHaveLength(1);
  });

  it('gives the pictures up 30 seconds after the last slide is drawn', async () => {
    const { done } = mount({ page: pageOf({ s1: picture('a') }) });
    await fill();
    await pass(29_000);
    expect(screen.getByRole('dialog').textContent).not.toContain('missing');
    await pass(1_000);
    expect(screen.getByRole('dialog').textContent).toContain('1 picture is missing.');
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await pass(1);
    expect([...gone(), done.calls, printed.length]).toEqual([true, 'Achilles', true, 1, 0]);
  });
});

describe('a browser that does not say when the print is over', () => {
  for (const [name, act_] of [
    ['a press on the page', () => fireEvent.pointerDown(document.body)],
    ['a key', () => fireEvent.keyDown(document.body, { key: 'a' })],
    ['the window getting the focus back', () => void window.dispatchEvent(new Event('focus'))],
    ['the button', () => fireEvent.click(screen.getByRole('button', { name: 'Close' }))],
  ] as const) {
    it(`is tidied up by ${name}`, async () => {
      const { done } = mount();
      await fill();
      expect([printed.length, list() !== null]).toEqual([1, true]);
      act(() => void act_());
      expect([...gone(), done.calls]).toEqual([true, 'Achilles', true, 1]);
    });
  }

  it('is tidied up when the print styles stop applying', async () => {
    let changed: ((event: { matches: boolean }) => void) | null = null;
    window.matchMedia = ((query: string) => ({
      matches: false,
      addEventListener: (_: string, listener: (event: { matches: boolean }) => void) => query === 'print' && (changed = listener),
      removeEventListener() {},
    })) as unknown as typeof matchMedia;
    const { done } = mount();
    await fill();
    act(() => changed!({ matches: true }));
    expect(done.calls).toBe(0);
    act(() => changed!({ matches: false }));
    expect([...gone(), done.calls]).toEqual([true, 'Achilles', true, 1]);
  });

  it('leaves nothing behind when it is taken away half way', async () => {
    const view = mount();
    await fill();
    view.unmount();
    expect(gone()).toEqual([true, 'Achilles', true]);
  });
});
