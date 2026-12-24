// What is worked out from the threads and the deck is worked out when those change, not at each render.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, renderHook } from '@testing-library/react';
import { page, shape } from '../../stage/__tests__/slideFixtures';
import { useGoToPlace } from '../useGoToPlace';
import { useOrdered, useSpots } from '../useOrdered';

afterEach(cleanup);

const slides = [{ id: 's1' }];
const thread = { id: 't1', anchor: { pageId: 's1', elementId: null }, createdAt: '2026-12-01T00:00:00.000Z' };

function counting() {
  const asked: string[] = [];
  const pageOf = (id: string) => (asked.push(id), page([], { id }));
  return { asked, pageOf };
}

describe('the order of the threads', () => {
  it('is kept while the threads and the deck are the same, whatever renders', () => {
    const { asked, pageOf } = counting();
    const view = renderHook(({ version }) => useOrdered([thread], slides, pageOf, version), { initialProps: { version: 1 } });
    const first = view.result.current;
    view.rerender({ version: 1 });
    expect(view.result.current).toBe(first);
    expect(asked.length).toBe(1);
    view.rerender({ version: 2 });
    expect(asked.length).toBe(2);
  });

  it('keeps the marks the same way', () => {
    const { asked, pageOf } = counting();
    const threads = [thread];
    const view = renderHook(({ version }) => useSpots(threads, slides, pageOf, version), { initialProps: { version: 1 } });
    const first = view.result.current;
    view.rerender({ version: 1 });
    expect(view.result.current).toBe(first);
    expect([asked.length, first.counts.get('s1')?.count]).toStrictEqual([1, 1]);
  });
});

describe('a wish to go to an object', () => {
  it('is dropped when another slide is the open one by then', () => {
    const chosen: (readonly string[])[] = [];
    const there = page([shape('a')], { id: 's2' });
    const model = { slides: () => [{ id: 's1' }, { id: 's2' }], page: () => there };
    const screen = (on: string) => ({ model: model as never, page: page([], { id: on }), pressSlide: () => {}, select: (ids: readonly string[]) => void chosen.push(ids), close: () => {} });
    const view = renderHook(({ on }) => useGoToPlace(screen(on)), { initialProps: { on: 's1' } });
    // The press of the slide does not arrive: the person took another one.
    view.result.current({ anchor: { pageId: 's2', elementId: 'a' } });
    view.rerender({ on: 's1' });
    view.rerender({ on: 's2' });
    expect(chosen).toStrictEqual([]);
  });
});
