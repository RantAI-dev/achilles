import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { act } from '@testing-library/react';
import type { Page } from '../../deck';
import { mount, onScreen, pageOf, picture, press } from './showHarness';

const moving = (type: Page['transition']['type'], ms = 400) => (id: string) => pageOf(id, { transition: { type, ms } });
const pass = (time: number) => act(() => void jest.advanceTimersByTime(time));
const animation = () => [...document.querySelectorAll<HTMLElement>('[data-layer]')].map((layer) => [layer.dataset.layer, layer.style.animation]);
const still = [['coming', '']];

const asked: string[] = [];
const { matchMedia, Image: RealImage } = globalThis;

beforeEach(() => {
  jest.useFakeTimers();
  asked.length = 0;
  globalThis.Image = class {
    set src(url: string) {
      asked.push(url);
    }
  } as unknown as typeof Image;
});
afterEach(() => {
  jest.useRealTimers();
  globalThis.Image = RealImage;
  window.matchMedia = matchMedia;
});

describe('the transition of the slide that comes', () => {
  it.each([
    ['fade', [['leaving', ''], ['coming', 'show-fade 400ms ease both']]],
    ['push', [['leaving', 'show-push-out 400ms ease both'], ['coming', 'show-push 400ms ease both']]],
    ['wipe', [['leaving', ''], ['coming', 'show-wipe 400ms ease both']]],
  ] as const)('runs for its time: %s', (type, during) => {
    mount({ page: moving(type) });
    expect(animation()).toEqual(still);
    press('ArrowRight');
    expect(animation()).toEqual(during.map((layer) => [...layer]));
    expect(onScreen()).toEqual(['Slide 1, Welcome', 'Slide 2, Agenda']);
    pass(400);
    expect([animation(), onScreen()]).toEqual([still, ['Slide 2, Agenda']]);
  });

  it('is not there for none, for no time, going back, or for those who want less motion', () => {
    for (const page of [moving('none'), moving('fade', 0)]) {
      const view = mount({ page });
      press('ArrowRight');
      expect(animation()).toEqual(still);
      view.unmount();
    }
    const back = mount({ page: moving('fade'), start: 's2' });
    press('ArrowLeft');
    expect(animation()).toEqual(still);
    back.unmount();
    window.matchMedia = ((query: string) => ({ matches: query.includes('reduced-motion'), addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
    mount({ page: moving('push') });
    press('ArrowRight');
    expect(animation()).toEqual(still);
  });

  it('is finished at once by a key, which then does its own', () => {
    mount({ page: moving('fade') });
    press('ArrowRight');
    press('q');
    expect([animation(), onScreen()]).toEqual([still, ['Slide 2, Agenda']]);
    press('ArrowLeft');
    press('ArrowRight');
    press('ArrowRight');
    expect(onScreen()).toEqual(['Slide 2, Agenda', 'Slide 4, Thanks']);
  });
});

describe('the pictures of the next slide', () => {
  it('are asked for and loaded before it is shown', () => {
    const wanted: string[] = [];
    const imageUrl = ({ id }: { id: string }) => {
      wanted.push(id);
      return { url: `blob:${id}` };
    };
    mount({ imageUrl });
    expect(wanted).toContain(picture.id);
    expect(asked).toEqual(['blob:pic-2']);
  });

  it('are loaded once their address is there, also those of the background', () => {
    const view = mount({ imageUrl: () => 'loading' });
    expect(asked).toEqual([]);
    view.change({
      imageUrl: ({ id }) => ({ url: `blob:${id}` }),
      page: (id) => pageOf(id, id === 's2' ? { background: { type: 'image', image: { ...picture, id: 'sky' }, mode: 'cover', alpha: 100_000 } } : {}),
    });
    expect(asked).toEqual(['blob:sky', 'blob:pic-2']);
  });
});
