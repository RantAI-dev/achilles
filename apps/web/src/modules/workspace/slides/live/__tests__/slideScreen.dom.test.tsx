// What the screen of a shared deck says and offers, over the real session and the fake room.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { toast } from 'sonner';
import { ApiError } from '../../../../../api/errors';
import { RuntimeProvider } from '../../../../../api/RuntimeProvider';
import { PHONE_QUERY } from '../../../../../lib/phone';
import { seedWorkspaceDataSource } from '../../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../../store/AchillesContext';
import { ALEX_ID, openWorkspaceAsset, resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { screenSetup, type Screen } from '../../../docs/__tests__/screenHarness';
import { useOwnRestore } from '../../../docs/docSessions';
import type { Picture } from '../../deck';
import { unsavedSlideText } from '../../model/touched';
import { other, served, slideIds, slidesOf } from '../../screen/__tests__/support';
import { useDeckPictures } from '../useDeckPictures';
import { DECK_ID, opened, root, settle } from './slideHarness';

const { matchMedia } = window;
const realClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const copied: string[] = [];
const takeClipboard = () => {
  copied.length = 0;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => void copied.push(text) } });
};
afterEach(() => {
  window.matchMedia = matchMedia;
  if (realClipboard) Object.defineProperty(navigator, 'clipboard', realClipboard);
  else delete (navigator as unknown as Record<string, unknown>).clipboard;
  act(() => void toast.dismiss());
  resetDemo();
});

const status = () => within(root()!).getAllByRole('status', { hidden: true })[0].textContent;
const notice = () => within(root()!).queryByRole('alert', { hidden: true })?.textContent ?? null;
const own = () => document.querySelector<HTMLTextAreaElement>('[aria-label="The text you typed"]')?.value ?? null;
const onSlide = () => document.activeElement?.getAttribute('role') === 'application';

/** Words into the speaker notes of the open slide, put in as a paste is. */
async function typeNotes(doc: Screen, words: string) {
  await userEvent.click(screen.getByRole('button', { name: 'Edit speaker notes' }));
  const clipboardData = { getData: (type: string) => (type === 'text/plain' ? words : ''), types: ['text/plain'], files: [], items: [] };
  await act(async () => void fireEvent.paste(root()!.querySelector('[data-notes] .ProseMirror')!, { clipboardData }));
  await settle(doc);
}

const WAYS = [
  ['a lost right', (doc: Screen) => doc.h.room.setRole(ALEX_ID, 'viewer')],
  ['a restore', (doc: Screen) => doc.h.room.restore(doc.h.room.snapshot())],
] as const;

describe('the screen of a shared deck', () => {
  it('says that the deck is saved, waits to be, or is only in this tab', async () => {
    const doc = await opened();
    expect(status()).toBe('Saved');
    doc.h.room.holdAcks();
    await typeNotes(doc, 'Plan');
    expect(status()).toBe('Saving…');
    act(() => doc.tab.setOnline(false));
    expect(status()).toBe('You are offline. Changes are only in this tab');
  }, 20000);

  it('says that the right to edit is gone, and edits again when it is back', async () => {
    const doc = await opened();
    act(() => doc.h.room.setRole(ALEX_ID, 'viewer'));
    await settle(doc);
    expect([notice(), status()]).toStrictEqual(['You can no longer edit this deck.', 'View only']);
    expect(screen.getByRole('toolbar').getAttribute('aria-label')).toBe('Slide view');
    doc.h.room.setRole(ALEX_ID, 'editor');
    act(() => doc.h.room.drop());
    await doc.advance(5_000);
    await settle(doc);
    expect([notice(), screen.getByRole('toolbar').getAttribute('aria-label')]).toStrictEqual([null, 'Slide editing']);
  }, 20000);

  it('lets a viewer raised to editor type at once, on the slide they chose', async () => {
    const doc = await opened({ before: (h) => h.room.setRole(ALEX_ID, 'viewer') });
    const slides = () => within(screen.getByRole('listbox')).getAllByRole('option');
    const chosen = () => slides().findIndex((slide) => slide.getAttribute('aria-current') === 'true');
    const tools = () => screen.getByRole('toolbar').getAttribute('aria-label');
    await userEvent.click(slides()[1]);
    await settle(doc);
    expect([tools(), screen.queryByRole('button', { name: 'Edit speaker notes' }) === null, chosen()]).toStrictEqual(['Slide view', true, 1]);
    const held = root();
    const socket = doc.h.room.live()[0];

    act(() => doc.h.room.setRole(ALEX_ID, 'editor'));
    await settle(doc);
    expect([tools(), chosen(), root() === held, doc.h.room.live()[0] === socket]).toStrictEqual(['Slide editing', 1, true, true]);

    await typeNotes(doc, 'Budget first');
    const second = slideIds(doc.h)[1];
    expect(served(doc.h, (model) => JSON.stringify(model.notes(second)))).toContain('Budget first');
    expect([status(), notice(), own(), document.querySelector('[data-sonner-toast]') === null]).toStrictEqual(['Saved', null, null, true]);
  }, 20000);

  it('says who restored it, and gives the focus to the open slide after a button', async () => {
    const doc = await opened();
    act(() => doc.h.room.restore(doc.h.room.snapshot()));
    await doc.advance(2_000);
    await settle(doc);
    expect(notice()).toContain('This deck was restored to an earlier version.');
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect([notice(), onSlide()]).toStrictEqual([null, true]);
  }, 20000);

  it('copies the waiting text of a deck that stopped saving', async () => {
    takeClipboard();
    const doc = await opened();
    doc.h.room.holdAcks();
    await typeNotes(doc, 'Travel');
    doc.h.room.limit = 'onAuth';
    act(() => doc.h.room.drop());
    await doc.advance(100_000);
    // One way to the words, the button of the notice.
    expect(screen.queryByRole('dialog') === null).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Copy unsaved' }));
    expect(copied).toStrictEqual(['Travel']);
  }, 20000);

  for (const [name, how] of WAYS) {
    it(`offers words typed and not saved once, after ${name}, with a way to copy them`, async () => {
      takeClipboard();
      const doc = await opened();
      act(() => doc.h.room.drop());
      await typeNotes(doc, 'Not yet saved');
      act(() => how(doc));
      await doc.advance(10_000);
      await settle(doc);
      const dialog = screen.getByRole('dialog', { name: 'Unsaved text' });
      expect(within(dialog).getByRole('region').textContent).toBe('Not yet saved');
      expect(own()).toBe(null);
      await userEvent.click(within(dialog).getByRole('button', { name: 'Copy text' }));
      expect(copied).toStrictEqual(['Not yet saved']);
      await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
      await settle(doc);
      expect([screen.queryByRole('dialog') === null, own()]).toStrictEqual([true, null]);
      await waitFor(() => expect(document.activeElement === document.body).toBe(false));
      expect(root()!.contains(document.activeElement)).toBe(true);
    }, 20000);
  }

  it('shows who else is here', async () => {
    const doc = await opened();
    const bea = await other(doc.h);
    await act(async () => {
      bea.session.setAwareness({ page: 's1' });
      await doc.h.advance(500);
    });
    expect(screen.getByRole('list', { name: 'Also here' }).querySelectorAll('li')).toHaveLength(1);
  }, 20000);

  it('keeps typed words when the deck is left while the connection is down', async () => {
    const doc = await opened();
    act(() => doc.h.room.drop());
    await typeNotes(doc, 'Kept on the way');
    act(() => openWorkspaceAsset!('461c34b1-cc61-5594-941f-bcff5bc1d770'));
    await waitFor(() => expect(root() === null).toBe(true));
    await doc.advance(60_000);
    expect(served(doc.h, (model) => JSON.stringify(model.notes('s1')))).toContain('Kept on the way');
  }, 20000);

  it('keeps the words of a text that went away in a message, when the deck is left unread', async () => {
    let box = '';
    const doc = await opened({
      fill: (model) => (slidesOf(2)(model), void (box = model.actions.addText('s1', [952_500, 2_857_500, 3_810_000, 571_500]) as string)),
    });
    const bea = await other(doc.h);
    await settle(doc);
    const button = root()!.querySelector<HTMLButtonElement>(`button[data-id="${box}"]`)!;
    await act(async () => void fireEvent.click(button));
    await act(async () => void fireEvent.keyDown(button, { key: 'Enter' }));
    const clipboardData = { getData: (type: string) => (type === 'text/plain' ? 'Half a sentence' : ''), types: ['text/plain'], files: [], items: [] };
    await act(async () => void fireEvent.paste(root()!.querySelector('[data-text-layer] .ProseMirror')!, { clipboardData }));
    await bea.does((model) => void model.actions.remove('s1', [box]));
    await settle(doc);
    expect(own()).toBe('Half a sentence');
    act(() => openWorkspaceAsset!('461c34b1-cc61-5594-941f-bcff5bc1d770'));
    await waitFor(() => expect(root() === null).toBe(true));
    const kept = toast.getToasts().map((one) => JSON.stringify((one as { description?: unknown }).description));
    expect(kept.join()).toContain('Half a sentence');
  }, 20000);

  for (const [name, leave] of [
    ['Close', async () => userEvent.click(within(screen.getByRole('dialog', { name: 'Your text' })).getAllByRole('button', { name: 'Close' }).at(-1)!)],
    ['Escape', async () => userEvent.keyboard('{Escape}')],
    [
      'Copy and Close',
      async () => {
        const dialog = within(screen.getByRole('dialog', { name: 'Your text' }));
        await userEvent.click(dialog.getByRole('button', { name: 'Copy' }));
        await userEvent.click(dialog.getAllByRole('button', { name: 'Close' }).at(-1)!);
      },
    ],
  ] as const) {
    it(`gives the focus to the open slide after ${name} of the words of a text that went away`, async () => {
      takeClipboard();
      let box = '';
      const doc = await opened({
        fill: (model) => (slidesOf(2)(model), void (box = model.actions.addText('s1', [952_500, 2_857_500, 3_810_000, 571_500]) as string)),
      });
      const bea = await other(doc.h);
      await settle(doc);
      const button = root()!.querySelector<HTMLButtonElement>(`button[data-id="${box}"]`)!;
      await act(async () => void fireEvent.click(button));
      await act(async () => void fireEvent.keyDown(button, { key: 'Enter' }));
      const clipboardData = { getData: (type: string) => (type === 'text/plain' ? 'Half a sentence' : ''), types: ['text/plain'], files: [], items: [] };
      await act(async () => void fireEvent.paste(root()!.querySelector('[data-text-layer] .ProseMirror')!, { clipboardData }));
      await bea.does((model) => void model.actions.remove('s1', [box]));
      await settle(doc);
      expect(own()).toBe('Half a sentence');
      await leave();
      await settle(doc);
      expect(screen.queryByRole('dialog') === null).toBe(true);
      await waitFor(() => expect(onSlide()).toBe(true));
    }, 20000);
  }

  it('is only looked at and presented on a phone, with its status', async () => {
    window.matchMedia = ((query: string) => ({ matches: query === PHONE_QUERY, addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
    await opened();
    expect(status()).toBe('Saved');
    expect(within(root()!).queryByRole('toolbar') === null).toBe(true);
    expect(within(root()!).queryByRole('application') === null).toBe(true);
    expect(within(root()!).getByRole('button', { name: 'Present' }) === null).toBe(false);
    expect(root()!.getAttribute('data-phone-footer')).toBe('');
  }, 20000);
});

describe('the pictures of a deck', () => {
  const PICTURE = '/v1/blobs/11111111-2222-4333-8444-555555555555';
  const ADDRESS = 'https://files.example/picture.png';
  const pictured = (asked: string[], refuses: () => boolean = () => false) => ({
    fill: (model: Parameters<ReturnType<typeof slidesOf>>[0]) => {
      slidesOf(2)(model);
      model.actions.addImage('s1', { src: PICTURE, width: 100, height: 50 }, [952_500, 952_500, 1_905_000, 952_500]);
    },
    script: async (req: { path: string }, pass: () => Promise<unknown>) => {
      if (!req.path.includes('/images/')) return pass();
      asked.push(req.path);
      if (refuses()) throw new ApiError({ status: 404, code: 'not_found', message: 'm' });
      return { url: ADDRESS, contentType: 'image/png', expiresAt: new Date(Date.now() + 300_000).toISOString() };
    },
  });
  const drawn = () => root()!.querySelectorAll(`image[href="${ADDRESS}"]`).length;

  it('are asked for once each, as the pictures of a document are', async () => {
    const asked: string[] = [];
    const doc = await opened(pictured(asked));
    await settle(doc);
    // On the slide and on its thumbnail.
    await waitFor(() => expect(drawn()).toBeGreaterThan(0));
    expect(asked).toStrictEqual([`/v1/workspace/assets/${DECK_ID}/images/11111111-2222-4333-8444-555555555555/download`]);
  }, 20000);

  it('are asked for again after a failure once the connection is back', async () => {
    const asked: string[] = [];
    let refusing = true;
    const doc = await opened(pictured(asked, () => refusing));
    await settle(doc);
    expect(drawn()).toBe(0);
    const before = asked.length;
    refusing = false;
    act(() => doc.h.room.drop());
    await doc.advance(5_000);
    await settle(doc);
    await waitFor(() => expect(drawn()).toBeGreaterThan(0));
    expect(asked).toHaveLength(before + 1);
  }, 20000);
});

describe('a picture that is there at the first render', () => {
  it('loads under strict mode, which runs the effects of a screen twice', async () => {
    const { runtime } = screenSetup({ script: async () => ({ url: 'https://files.example/first.png', contentType: 'image/png', expiresAt: new Date(Date.now() + 300_000).toISOString() }) });
    const Probe = () => {
      const source = useDeckPictures(DECK_ID, true)({ src: '/v1/blobs/11111111-2222-4333-8444-555555555555' } as Picture);
      return <p>{typeof source === 'string' ? source : source.url}</p>;
    };
    render(
      <StrictMode>
        <RuntimeProvider runtime={runtime}>
          <Probe />
        </RuntimeProvider>
      </StrictMode>,
    );
    await screen.findByText('https://files.example/first.png');
  });
});

describe('a restore from this deck\'s own history', () => {
  it('opens the session that offers unsaved words', async () => {
    const { screen: doc, runtime } = screenSetup();
    const options: unknown[] = [];
    const open = doc.sessions.open;
    doc.sessions.open = (...args) => (options.push(args[3]), open(...args));
    const { result } = renderHook(() => useOwnRestore({ id: DECK_ID, title: 'Kickoff', kind: 'slide' }, true), {
      wrapper: ({ children }) => (
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <RuntimeProvider runtime={runtime}>{children}</RuntimeProvider>
        </AchillesProvider>
      ),
    });
    act(() => result.current.onRestoreStarted!());
    await waitFor(() => expect(options).toHaveLength(1));
    expect((options[0] as { touched: unknown }).touched).toBe(unsavedSlideText);
  });
});
