// Signing out asks first while this person has unsaved document text, and only then.
import '@testing-library/react';
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLayoutEffect } from 'react';
import type { ApiConfig } from '../../api/config';
import { createAppRuntime } from '../../api/runtime';
import { append } from '../../lib/docSync/__tests__/support/docs';
import { Harness } from '../../lib/docSync/__tests__/support/harness';
import { createDocSessions, type DocSessions } from '../../lib/docSync/sessions';
import { createUnsentTextStore } from '../../lib/docSync/unsentText';
import { desktopAlerts, watchLogout } from '../../lib/notifications/desktopAlerts';
import { resetAllStores } from '../../store/resetRegistry';
import { useSession } from '../SessionContext';
import { SessionProvider } from '../SessionProvider';

const API: ApiConfig = { mode: 'api', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' };

const ME = {
  capabilities: [],
  organization: { id: 'org-1', name: 'Achilles', slug: 'achilles', role: 'member' },
  user: { id: 'ada', displayName: 'Ada Lovelace', email: 'ada@lovelace.dev' },
} as unknown as Parameters<typeof SessionProvider>[0]['me'];

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const run of cleanups.splice(0)) run();
  desktopAlerts.closeAll();
  resetAllStores();
  sessionStorage.clear();
});

const stored = () => createUnsentTextStore(sessionStorage).list('ada');

/** An entry an earlier page of this tab left behind. */
function leftBehind(assetId: string, title: string, text: string) {
  createUnsentTextStore(sessionStorage, 'earlier-page').save({
    userId: 'ada',
    assetId,
    title,
    blocks: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
    savedAt: Date.parse('2026-12-20T09:30:00.000Z'),
  });
}

/** The signed-in shell over the real runtime. `events` says what signing out did, in order. */
async function setup(client: 'not loaded' | 'loaded' | 'fails to load' = 'loaded') {
  const events: string[] = [];
  const h = new Harness();
  const tab = h.tab('ada');
  let sessions: DocSessions | null = null;
  const runtime = createAppRuntime(API, null, {
    fetch: async (input) => {
      events.push(`request ${String(input)}, ${stored().length} stored`);
      return new Response(null, { status: 204 });
    },
    importDocSync:
      client === 'fails to load'
        ? () => Promise.reject(new Error('chunk not found'))
        : async () => ({
            createDocSessions: () => {
              const made = createDocSessions({ ...tab.deps, unsentText: createUnsentTextStore(sessionStorage) });
              const { destroyAll } = made;
              made.destroyAll = () => {
                events.push('sessions destroyed');
                destroyAll();
              };
              cleanups.push(destroyAll);
              sessions = made;
              return made;
            },
          }),
  });
  if (client !== 'not loaded') await runtime.loadDocSessions().catch(() => {});

  class FakeNotification {
    onclose: (() => void) | null = null;
    close(): void {
      events.push('alert closed');
      this.onclose?.();
    }
  }
  desktopAlerts.track('ada', 'n-1', {
    notification: new FakeNotification() as unknown as Notification,
    notificationId: 'n-1',
    occurredAt: '2026-12-04T09:00:00.000Z',
  });
  let told = 0;
  cleanups.push(watchLogout('ada', () => (told += 1)));

  function Probe() {
    const { signOut } = useSession();
    return (
      <button type="button" onClick={() => void signOut()}>
        leave
      </button>
    );
  }
  /** The dialog's text on each person's first commit, or null. */
  const drawn: (string | null)[] = [];
  function Watch({ userId }: { userId: string }) {
    useLayoutEffect(() => {
      drawn.push(document.querySelector('[role="dialog"]')?.textContent ?? null);
    }, [userId]);
    return null;
  }
  const queries = new QueryClient();
  const app = (userId: string) => (
    <QueryClientProvider client={queries}>
      <SessionProvider
        me={{ ...ME, user: { ...ME.user, id: userId } }}
        runtime={runtime}
        navigate={(to) => events.push(`navigate ${to}`)}
      >
        <Probe />
      </SessionProvider>
      <Watch userId={userId} />
    </QueryClientProvider>
  );
  const { rerender } = render(app('ada'));
  // Signing in ends whatever the runtime had loaded before; what follows is about signing out.
  events.length = 0;

  const settle = () => act(() => h.settle());
  const open = async (assetId = 'asset-1', title = 'Weekly plan') => {
    const handle = sessions!.open('ada', assetId, title);
    await settle();
    return handle.session;
  };
  const goAway = async () => {
    tab.setOnline(false);
    h.room.drop();
    await settle();
  };
  /** A change that cannot reach the server, not yet written to the store. */
  const typeOffline = async (words = ' typed') => {
    const session = await open();
    await goAway();
    act(() => append(session.getSnapshot().doc!, 0, words));
    await settle();
    return session;
  };

  return {
    h,
    tab,
    events,
    settle,
    open,
    goAway,
    typeOffline,
    sessions: () => sessions,
    drawn,
    /** Another person in the same provider, as after a re-read of who is signed in. */
    become: (userId: string) => rerender(app(userId)),
    told: () => told,
    leave: () => userEvent.click(screen.getByRole('button', { name: 'leave' })),
  };
}

const question = () => screen.queryByRole('dialog', { name: 'Sign out?' });
const answer = (name: string) => userEvent.click(within(question()!).getByRole('button', { name }));
const signedOut = (events: string[]) =>
  waitFor(() => expect(events.at(-1)).toBe('navigate /login'));
const requests = (events: string[]) => events.filter((event) => event.startsWith('request'));
const quiet = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 30)));

describe('signing out with nothing unsaved goes on as before', () => {
  for (const client of ['not loaded', 'loaded', 'fails to load'] as const) {
    it(`with the document client ${client}`, async () => {
      const s = await setup(client);
      await s.leave();
      expect(question() === null).toBe(true);
      await signedOut(s.events);
      expect(s.events).toEqual(['alert closed', 'request /v1/auth/logout, 0 stored', 'navigate /login']);
      await waitFor(() => expect(s.told()).toBe(1));
    });
  }

  it('after a document whose text the server has', async () => {
    const s = await setup();
    const session = await s.open();
    act(() => append(session.getSnapshot().doc!, 0, ' saved'));
    await s.settle();
    await s.leave();
    expect(question() === null).toBe(true);
    await signedOut(s.events);
    expect(s.events).not.toContain('sessions destroyed');
  });
});

describe('signing out with unsaved text asks first', () => {
  it('names the open document, with the focus on Cancel', async () => {
    const s = await setup();
    await s.typeOffline();
    await s.leave();
    const dialog = question()!;
    expect(within(dialog).getByText('Weekly plan') !== null).toBe(true);
    expect(dialog.textContent).toContain('Signing out deletes it.');
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    await waitFor(() => expect(document.activeElement === cancel).toBe(true));
    expect(within(dialog).getByRole('button', { name: 'Sign out' }) !== null).toBe(true);
    expect(within(dialog).getByRole('button', { name: 'Copy unsaved text' }) !== null).toBe(true);
  });

  it('names a document of an earlier page, also with the client not loaded', async () => {
    leftBehind('asset-9', 'Offsite agenda', 'Book the room');
    const s = await setup('not loaded');
    await s.leave();
    expect(within(question()!).getByText('Offsite agenda') !== null).toBe(true);
    expect(s.sessions()).toBeNull();
  });

  it('asks over earlier text when the client fails to load', async () => {
    leftBehind('asset-9', 'Offsite agenda', 'Book the room');
    const s = await setup('fails to load');
    await s.leave();
    await answer('Sign out');
    await signedOut(s.events);
    expect(stored()).toEqual([]);
  });

  it('asks while a refused change waits in its recovery', async () => {
    const s = await setup();
    const session = await s.typeOffline(' refused');
    s.h.room.nextUpdate({ refuse: 4400 });
    s.tab.setOnline(true);
    await act(() => s.h.advance(5_000));
    expect(session.getSnapshot().recovery).not.toBeNull();
    expect(session.getSnapshot().unsent).toBe(0);
    await s.leave();
    expect(within(question()!).getByText('Weekly plan') !== null).toBe(true);
  });

  it('copies the queued text, also what was typed a moment ago, and the earlier text', async () => {
    leftBehind('asset-9', 'Offsite agenda', 'Book the room');
    const s = await setup();
    await s.typeOffline();
    expect(stored().map((entry) => entry.assetId)).toEqual(['asset-9']);
    const written: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => void written.push(text) },
    });
    await s.leave();
    await answer('Copy unsaved text');
    await waitFor(() => expect(written.length).toBe(1));
    expect(written[0]).toBe('Weekly plan\nShared plan typed\n\nOffsite agenda\nBook the room');
    expect(question() !== null).toBe(true);
  });
});

describe('the answer', () => {
  it('yes deletes the text and ends the sessions before anything else', async () => {
    leftBehind('asset-9', 'Offsite agenda', 'Book the room');
    const s = await setup();
    await s.typeOffline();
    expect(s.events).toEqual([]);
    await s.leave();
    await answer('Sign out');
    await signedOut(s.events);
    expect(s.events).toEqual([
      'sessions destroyed',
      'alert closed',
      'request /v1/auth/logout, 0 stored',
      'navigate /login',
    ]);
    expect(stored()).toEqual([]);
    expect(s.sessions()!.unsent()).toEqual([]);
    expect(question() === null).toBe(true);
    await waitFor(() => expect(s.told()).toBe(1));
  });

  const ways: [string, () => Promise<unknown> | unknown][] = [
    ['Cancel', () => answer('Cancel')],
    ['Escape', () => userEvent.keyboard('{Escape}')],
    [
      'a click outside',
      () => userEvent.click(document.querySelector('[role="presentation"][data-open]')!),
    ],
  ];
  for (const [name, decline] of ways) {
    it(`${name} changes nothing`, async () => {
      leftBehind('asset-9', 'Offsite agenda', 'Book the room');
      const s = await setup();
      await s.typeOffline();
      await act(() => s.h.advance(300));
      await s.leave();
      await decline();
      await waitFor(() => expect(question() === null).toBe(true));
      await quiet();
      expect(s.events).toEqual([]);
      expect(s.told()).toBe(0);
      expect(stored().length).toBe(2);
      expect(s.sessions()!.unsent().length).toBe(1);
      // And it asks again the next time.
      await s.leave();
      expect(question() !== null).toBe(true);
    });
  }

  it('gives one question and one sign-out for two quick clicks', async () => {
    const s = await setup();
    await s.typeOffline();
    const button = screen.getByRole('button', { name: 'leave' });
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(screen.getAllByRole('dialog').length).toBe(1);
    await answer('Sign out');
    act(() => void fireEvent.click(button));
    await signedOut(s.events);
    await quiet();
    expect(requests(s.events).length).toBe(1);
    expect(question() === null).toBe(true);
  });

  it('claims nothing lost when the text was saved while it was open', async () => {
    const s = await setup();
    const session = await s.typeOffline();
    await s.leave();
    s.tab.setOnline(true);
    await act(() => s.h.advance(5_000));
    expect(session.getSnapshot().unsent).toBe(0);
    const dialog = question()!;
    await waitFor(() => expect(dialog.textContent).toContain('All your text is saved now.'));
    expect(dialog.textContent).not.toContain('Weekly plan');
    expect(dialog.textContent).not.toContain('deletes');
    expect(within(dialog).queryByRole('button', { name: 'Copy unsaved text' }) === null).toBe(true);
    await answer('Sign out');
    await signedOut(s.events);
  });
});

describe('signing out over a document client that throws', () => {
  async function broken() {
    leftBehind('asset-9', 'Offsite agenda', 'Book the room');
    const s = await setup();
    const fail = () => {
      throw new Error('broken client');
    };
    Object.assign(s.sessions()!, { unsent: fail, open: fail, subscribe: fail, destroyAll: fail });
    return s;
  }

  it('still names and copies the stored text', async () => {
    const s = await broken();
    const written: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => void written.push(text) },
    });
    await s.leave();
    expect(question()?.textContent ?? '').toContain('Offsite agenda');
    await answer('Copy unsaved text');
    await waitFor(() => expect(written).toEqual(['Book the room']));
  });

  it('still removes the stored text after a yes', async () => {
    const s = await broken();
    await s.leave();
    expect(question() !== null).toBe(true);
    await answer('Sign out');
    await signedOut(s.events);
    expect(stored()).toEqual([]);
  });
});

describe('the person changes while the question is open', () => {
  it('takes the question away as a no, and asks the new person anew', async () => {
    leftBehind('asset-9', 'Offsite agenda', 'Book the room');
    const s = await setup();
    await s.leave();
    expect(question() !== null).toBe(true);

    s.become('grace');
    expect(s.drawn.at(-1)).toBeNull();
    expect(question() === null).toBe(true);
    createUnsentTextStore(sessionStorage, 'earlier-page').save({
      userId: 'grace',
      assetId: 'asset-2',
      title: 'Budget notes',
      blocks: [{ type: 'paragraph', content: [{ type: 'text', text: 'Cut travel' }] }],
      savedAt: 1,
    });
    await quiet();
    expect(requests(s.events)).toEqual([]);

    await s.leave();
    expect(question()?.textContent).toContain('Budget notes');
    expect(question()?.textContent).not.toContain('Offsite agenda');
  });
});
