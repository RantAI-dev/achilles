import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent, render } from '@testing-library/react';
import { Harness } from '../../../../../lib/docSync/__tests__/support/harness';
import { PHONE_QUERY } from '../../../../../lib/phone';
import { SheetEditor } from '../SheetEditor';
import { mount, room, useGridSize, type Mounted } from './support/mount';
import { StandInText } from './support/standInText';

useGridSize(beforeAll, afterAll);

const filled = () =>
  room((model) => {
    model.actions.setCells(model.raw.order[0], [[1, 1, 'first']]);
    model.actions.addSheet('Two');
  });

/** The server puts an older version back, which every screen loads anew. */
async function restore(view: Mounted, state: Uint8Array) {
  await act(() => void view.h.room.restore(state));
  await view.settle();
  await act(() => view.h.advance(5_000));
  await view.settle(180);
}

/** As a browser whose screen matches `matching` and nothing else, while `run` goes on. */
async function screenThatMatches(matching: string, run: () => Promise<void>) {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === matching,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  try {
    await run();
  } finally {
    window.matchMedia = original;
  }
}

describe('a sheet that is opened', () => {
  test('gives the grid the focus, so that what is typed at once is written', async () => {
    const view = await mount(filled());
    expect(document.activeElement === view.input()).toBe(true);
    fireEvent.input(document.activeElement!, { target: { value: 'typed' } });
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    await view.settle();
    expect(view.stored(1, 1)).toBe('typed');
  });

  test('gives a reader the focus too, for the arrow keys', async () => {
    const given = filled();
    given.h.room.setRole('ada', 'viewer');
    const view = await mount(given);
    expect(document.activeElement === view.input()).toBe(true);
    view.key('ArrowDown');
    expect(view.nameBox().value).toBe('A2');
  });

  test('leaves the focus where something else has it', async () => {
    const field = document.body.appendChild(document.createElement('input'));
    try {
      field.focus();
      const view = await mount(filled());
      expect(view.input() === null).toBe(false);
      expect(document.activeElement === field).toBe(true);
    } finally {
      field.remove();
    }
  });

  test.each([
    ['a phone', PHONE_QUERY],
    ['a touch device', '(hover: none) and (pointer: coarse)'],
  ])('takes no focus on %s, where that opens the keyboard', async (_what, query) => {
    await screenThatMatches(query, async () => {
      const view = await mount(filled());
      expect(document.activeElement === view.input()).toBe(false);
    });
  });
});

describe('a new document object', () => {
  test('does not take the focus again', async () => {
    const view = await mount(filled());
    view.input().focus();
    view.input().blur();
    await restore(view, view.h.room.snapshot());
    expect(view.input() === null).toBe(false);
    expect(document.activeElement === document.body).toBe(true);
  });

  test('shows a quiet loading state until there is one', async () => {
    const h = new Harness({ lines: [] });
    const session = h.tab('ada').open();
    const view = render(<SheetEditor session={session} me={{ id: 'ada', displayName: 'Ada' }} text={new StandInText()} />);
    expect(view.getByRole('status').textContent).toBe('Loading sheet');
    expect(view.queryByRole('grid') === null).toBe(true);
    view.unmount();
    await act(() => h.settle());
  });

  test('is read and calculated anew, keeping the open sheet and the selection', async () => {
    const view = await mount(filled());
    fireEvent.click(view.getByRole('tab', { name: 'Two' }));
    view.click(2, 2);
    const before = view.h.room.snapshot();
    view.type('=1+2');
    view.key('Enter');
    await view.settle(180);
    view.click(2, 2);
    expect(view.cell(2, 2)).toBe('3');

    await restore(view, before);
    expect(view.getByRole('tab', { name: 'Two' }).getAttribute('aria-selected')).toBe('true');
    expect(view.nameBox().value).toBe('B2');
    expect(view.cell(2, 2)).toBe('');
    view.type('=2+3');
    view.key('Enter');
    await view.settle(180);
    expect(view.cell(2, 2)).toBe('5');
    expect(view.stored(2, 2, view.serverModel((model) => model.raw.order[1]))).toBe('=2+3');
  });

  test('closes an open edit and offers its text', async () => {
    const view = await mount(filled());
    view.click(3, 1);
    view.type('half done');
    await restore(view, view.h.room.snapshot());
    const notices = view.getByRole('region', { name: 'Notices' }).textContent;
    expect(notices).toContain('half done');
    expect(notices).toContain('the document had to be loaded again');
    expect(view.input().value).not.toContain('half done');
    expect(view.stored(3, 1)).toBeUndefined();
  });
});

describe('an open edit when the document is asked for again', () => {
  test.each([
    ['a conflict that keeps the copy shown here', 4409],
    ['a refused change', 4400],
  ])('is not said to be lost to a reload after %s', async (_what, code) => {
    const view = await mount(filled());
    view.click(3, 1);
    view.type('half done');
    const { room } = view.h;
    await act(() => void room.end(room.last(), code));
    await view.settle(180);
    const notices = view.getByRole('region', { name: 'Notices' }).textContent;
    expect(notices).toContain('Your edit was not saved: the document had to be loaded again.');
    expect(notices).toContain('half done');
  });
});
