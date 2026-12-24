import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, within } from '@testing-library/react';
import { blocksToText } from '../../../docs/blocksToText';
import { unsavedSlideText } from '../../model/touched';
import { mount, room } from './support';

type View = Awaited<ReturnType<typeof mount>>;

const WAYS = [
  ['a lost right', (view: View) => view.h.room.setRole('ada', 'viewer')],
  ['a restore', (view: View) => view.h.room.restore(view.h.room.snapshot())],
] as const;

const own = () => document.querySelector<HTMLTextAreaElement>('[aria-label="The text you typed"]')?.value ?? null;
const held = (view: View) => blocksToText(view.session.getSnapshot().recovery?.blocks ?? []);

/** Words typed into the notes while the connection is down, so the server never has them. */
async function typeUnsaved(view: View, words: string) {
  await act(async () => void fireEvent.click(view.getByRole('button', { name: 'Edit speaker notes' })));
  view.h.room.drop();
  const clipboardData = { getData: (type: string) => (type === 'text/plain' ? words : ''), types: ['text/plain'], files: [], items: [] };
  await act(async () => void fireEvent.paste(view.find('[data-notes] .ProseMirror'), { clipboardData }));
}

async function end(view: View, how: (view: View) => void) {
  await act(async () => {
    how(view);
    await view.h.advance(10_000);
  });
  await view.settle();
  expect(view.session.getSnapshot().doc).toBeDefined();
}

describe('words typed and not saved', () => {
  for (const [name, how] of WAYS) {
    it(`are offered once, by the recovery, after ${name}`, async () => {
      const view = await mount(room(), 'ada', { touched: unsavedSlideText });
      await typeUnsaved(view, 'Not yet saved');
      await end(view, how);
      expect([held(view), own()]).toStrictEqual(['Not yet saved', null]);
      // Closing the recovery does not bring the screen's own offer up afterwards.
      await act(async () => view.session.dismissRecovery());
      await view.settle();
      expect(own()).toBe(null);
    });

    it(`are offered by the screen after ${name} when no recovery holds them`, async () => {
      // A reader that finds nothing, as one that fails on a document it cannot read.
      const view = await mount(room(), 'ada', { touched: () => [] });
      await typeUnsaved(view, 'Not yet saved');
      await end(view, how);
      expect([held(view), own()]).toStrictEqual(['', 'Not yet saved']);
    });
  }

  it('are left to "Copy unsaved" when the deck stops being open live', async () => {
    const view = await mount(room(), 'ada', { touched: unsavedSlideText });
    await typeUnsaved(view, 'Not yet saved');
    view.h.room.limit = 'onAuth';
    await act(async () => void (await view.h.advance(100_000)));
    await view.settle();
    const { phase, unsent } = view.session.getSnapshot();
    expect([phase === 'live', unsent > 0, blocksToText(view.session.unsentCopy()?.blocks ?? []), own()]).toStrictEqual([false, true, 'Not yet saved', null]);
  });
});

describe('the copy of words that no recovery holds', () => {
  const real = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  afterEach(() => {
    if (real) Object.defineProperty(navigator, 'clipboard', real);
    else delete (navigator as unknown as Record<string, unknown>).clipboard;
  });

  for (const [name, writeText, said] of [
    ['was taken', async () => {}, 'Copied'],
    ['was refused', async () => Promise.reject(new Error('NotAllowedError')), 'Could not copy. Select the text and copy it.'],
  ] as const) {
    it(`says that it ${name}`, async () => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
      const view = await mount(room(), 'ada', { touched: () => [] });
      await typeUnsaved(view, 'Not yet saved');
      await end(view, WAYS[0][1]);
      const dialog = within(document.querySelector<HTMLElement>('[role="dialog"]')!);
      await act(async () => void fireEvent.click(dialog.getByRole('button', { name: 'Copy' })));
      expect(dialog.getByRole('status').textContent).toBe(said);
      // The words stay to be selected.
      expect(own()).toBe('Not yet saved');
    });
  }
});

