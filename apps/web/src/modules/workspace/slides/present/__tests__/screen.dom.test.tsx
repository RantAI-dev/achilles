import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { act, fireEvent, screen as page } from '@testing-library/react';
import { StrictMode } from 'react';
import { PHONE_QUERY } from '../../../../../lib/phone';
import { page as slidePage, paragraph, runStyle, shape, textBox } from '../../stage/__tests__/slideFixtures';
import { fakeScreen } from './fakeScreen';
import { mount, onScreen, overlay, pageOf, press, stayOnPage } from './showHarness';

let screen: ReturnType<typeof fakeScreen>;
const { matchMedia } = window;
const settle = () => act(async () => {});
const visibility = (state: DocumentVisibilityState) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  act(() => void document.dispatchEvent(new Event('visibilitychange')));
};

beforeEach(() => {
  screen = fakeScreen();
});
afterEach(() => {
  screen.restore();
  window.matchMedia = matchMedia;
  setSystemTime();
});

describe('full screen', () => {
  it('is asked for on opening and left when presenting ends', async () => {
    const view = mount();
    await settle();
    expect(screen.full === document.documentElement).toBe(true);
    view.unmount();
    expect(screen.full === null).toBe(true);
  });

  it('is left again when it is granted only after the show is gone', async () => {
    const grants: (() => void)[] = [];
    Object.defineProperty(Element.prototype, 'requestFullscreen', {
      configurable: true,
      value(this: Element) {
        return new Promise<void>((done) => {
          grants.push(() => {
            screen.full = this;
            document.dispatchEvent(new Event('fullscreenchange'));
            done();
          });
        });
      },
    });
    const grantAll = () => act(async () => grants.splice(0).forEach((grant) => grant()));
    // A show that is up keeps it, also one that React has taken down and put up again.
    const view = mount({}, { wrapper: StrictMode });
    await grantAll();
    expect(screen.full === document.documentElement).toBe(true);
    view.unmount();
    screen.full = null;
    mount().unmount();
    await grantAll();
    expect(screen.full === null).toBe(true);
  });

  it('may be refused: the show fills the window instead', async () => {
    screen.refuses = true;
    const { ends } = mount();
    await settle();
    press('ArrowRight');
    expect([screen.requests, onScreen(), ends.calls]).toStrictEqual([1, ['Slide 2, Agenda'], []]);
  });

  it('ends the show when the browser leaves it', async () => {
    const { ends } = mount();
    await settle();
    act(() => screen.leave());
    expect(ends.calls).toStrictEqual([undefined]);
  });

  it('goes on when a clean-up of its own left it and the browser says so only later', async () => {
    // In strict mode React takes the presenter down once and puts it up again at once.
    Object.defineProperty(document, 'exitFullscreen', {
      configurable: true,
      value: () => new Promise<void>((done) => setTimeout(() => done(screen.leave()), 0)),
    });
    const { ends } = mount({}, { wrapper: StrictMode });
    await act(() => new Promise<void>((done) => setTimeout(done, 10)));
    expect(ends.calls).toStrictEqual([]);
    // A loss that comes from the browser ends it still, once.
    screen.full = document.documentElement;
    act(() => void document.dispatchEvent(new Event('fullscreenchange')));
    act(() => screen.leave());
    act(() => screen.leave());
    expect(ends.calls).toStrictEqual([undefined]);
  });

  it('may be lost to a tab that a link of the slide opens', async () => {
    setSystemTime(new Date('2026-12-23T10:00:00Z'));
    const link = { href: 'https://example.com' };
    const { ends } = mount({
      page: (id) =>
        id === 's1'
          ? slidePage([shape('t', { text: textBox('', { empty: false, paragraphs: [paragraph('', { runs: [{ type: 'text', text: 'Read on', style: runStyle(), link }] })] }) })], { id, number: 1 })
          : pageOf(id),
    });
    await settle();
    stayOnPage();
    fireEvent.click(page.getByRole('link', { name: 'Read on' }));
    act(() => screen.leave());
    expect(ends.calls).toStrictEqual([]);
    screen.full = document.documentElement;
    act(() => void document.dispatchEvent(new Event('fullscreenchange')));
    setSystemTime(new Date('2026-12-23T10:00:05Z'));
    act(() => screen.leave());
    expect(ends.calls).toStrictEqual([undefined]);
  });
});

describe('the screen and the focus', () => {
  it('stays awake while presenting, asked again once the page is seen again', async () => {
    const view = mount();
    await settle();
    expect(screen.locks.map((lock) => lock.released)).toEqual([false]);
    // The browser drops the lock of a hidden page by itself.
    visibility('hidden');
    await settle();
    expect(screen.locks).toHaveLength(1);
    visibility('visible');
    await settle();
    expect(screen.locks).toHaveLength(2);
    view.unmount();
    expect(screen.locks[1].released).toBe(true);
    visibility('visible');
    expect(screen.locks).toHaveLength(2);
  });

  it('gives back a wake lock that is granted only after the show is gone', async () => {
    const lock = { released: false, release: async () => void (lock.released = true) };
    let grant = () => {};
    const request = () => new Promise((done) => (grant = () => done(lock)));
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request } });
    mount().unmount();
    await act(async () => grant());
    expect(lock.released).toBe(true);
  });

  it('holds the focus and gives it back where it was', async () => {
    const opener = document.body.appendChild(document.createElement('button'));
    opener.focus();
    const view = mount();
    await settle();
    expect(overlay().contains(document.activeElement)).toBe(true);
    act(() => opener.focus());
    await settle();
    expect(overlay().contains(document.activeElement)).toBe(true);
    view.unmount();
    await settle();
    expect(document.activeElement === opener).toBe(true);
    opener.remove();
  });

  it.each(['phone', 'desktop'])('ends on Back, and takes its step of the history away when it ends otherwise (%s)', async (at) => {
    window.matchMedia = ((query: string) => ({ matches: at === 'phone' && query === PHONE_QUERY, addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
    window.history.replaceState({ at: 'deck' }, '');
    const first = mount();
    await settle();
    expect(window.history.state).toHaveProperty('phonePage');
    await act(async () => window.history.back());
    expect(first.ends.calls).toStrictEqual([undefined]);
    first.unmount();
    const second = mount();
    await settle();
    press('Escape');
    await settle();
    expect(second.ends.calls).toStrictEqual([undefined]);
    expect(window.history.state).toEqual({ at: 'deck' });
  });
});
