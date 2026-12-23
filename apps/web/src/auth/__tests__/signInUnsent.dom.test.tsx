// A signed-in person finds nobody else's unsent document text in the tab.
import '@testing-library/react';
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Suspense, use, useEffect } from 'react';
import type { ApiConfig } from '../../api/config';
import { type AppRuntime, createAppRuntime, type DocSyncModule } from '../../api/runtime';
import { createDemoRuntime } from '../../demo';
import { append } from '../../lib/docSync/__tests__/support/docs';
import { Harness } from '../../lib/docSync/__tests__/support/harness';
import { createDocSessions, type DocSessions } from '../../lib/docSync/sessions';
import { createUnsentTextStore } from '../../lib/docSync/unsentText';
import { queryClient as appQueryClient } from '../queryClient';
import { useSession } from '../SessionContext';
import { SessionProvider } from '../SessionProvider';
import { SessionGate } from '../SessionGate';
import { ME } from './fakeServer';

const API: ApiConfig = { mode: 'api', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' };
const DEMO: ApiConfig = { ...API, mode: 'demo' };

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const run of cleanups.splice(0)) run();
  appQueryClient.clear();
  sessionStorage.clear();
});

function leftBehind(userId: string) {
  createUnsentTextStore(sessionStorage, 'earlier-page').save({
    userId,
    assetId: 'asset-1',
    title: 'Weekly plan',
    blocks: [{ type: 'paragraph', content: [{ type: 'text', text: 'Book the room' }] }],
    savedAt: 1,
  });
}

const owners = () =>
  ['ada', 'grace'].filter((userId) => createUnsentTextStore(sessionStorage).list(userId).length > 0);

const person = (userId: string) =>
  ({ capabilities: [], organization: { id: 'org-1' }, user: { id: userId } }) as unknown as Parameters<
    typeof SessionProvider
  >[0]['me'];

/** Signs `userId` in, and says whose text the first thing inside the session could still read. */
function signIn(userId: string, runtime = createAppRuntime(API, null)) {
  const seen: string[][] = [];
  function Inside() {
    seen.push(owners());
    return null;
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SessionProvider me={person(userId)} runtime={runtime} navigate={() => {}}>
        <Inside />
      </SessionProvider>
    </QueryClientProvider>,
  );
  return seen[0];
}

describe('signing in', () => {
  it('keeps the text of the same person', () => {
    leftBehind('ada');
    expect(signIn('ada')).toEqual(['ada']);
    expect(owners()).toEqual(['ada']);
  });

  it('deletes the text of another person before anything inside can open a document', () => {
    leftBehind('ada');
    leftBehind('grace');
    expect(owners()).toEqual(['ada', 'grace']);
    expect(signIn('grace')).toEqual(['grace']);
    expect(owners()).toEqual(['grace']);
  });

  it('keeps the text of every persona on the demo door, which has no sign-in', () => {
    leftBehind('ada');
    leftBehind('grace');
    expect(signIn('ada', createAppRuntime(DEMO, createDemoRuntime()))).toEqual(['ada', 'grace']);
  });
});

/** The real runtime over the real sessions, with the client's arrival in the test's hands. */
function shared() {
  const h = new Harness();
  const tab = h.tab('ada');
  let destroyed = 0;
  const module: DocSyncModule = {
    createDocSessions: () => {
      const made = createDocSessions({ ...tab.deps, unsentText: createUnsentTextStore(sessionStorage) });
      const { destroyAll } = made;
      made.destroyAll = () => {
        destroyed += 1;
        destroyAll();
      };
      cleanups.push(destroyAll);
      return made;
    },
  };
  let arrive: (() => void) | null = null;
  const runtime = createAppRuntime(API, null, {
    fetch: async () => new Response(null, { status: 204 }),
    importDocSync: () => new Promise((resolve) => (arrive = () => resolve(module))),
  });
  const load = () => {
    const loading = runtime.loadDocSessions();
    return async () => {
      await act(async () => {
        arrive!();
        await loading;
      });
      return loading;
    };
  };
  const settle = () => act(() => h.settle());
  /** A change of an open document that cannot reach the server, not yet written to the store. */
  const typeOffline = async (sessions: DocSessions, userId: string) => {
    const { session, release } = sessions.open(userId, 'asset-1', 'Weekly plan');
    await settle();
    tab.setOnline(false);
    h.room.drop();
    await settle();
    act(() => append(session.getSnapshot().doc!, 0, ' typed'));
    await settle();
    release();
  };
  return { h, tab, runtime, load, typeOffline, settle, destroyed: () => destroyed };
}

/** The signed-in shell of one person, with a way out. `unmount` is what the gate does after a 401. */
function shell(userId: string, runtime: AppRuntime) {
  const went: string[] = [];
  function Probe() {
    const { signOut } = useSession();
    return (
      <button type="button" onClick={() => void signOut()}>
        leave
      </button>
    );
  }
  const { unmount } = render(
    <QueryClientProvider client={new QueryClient()}>
      <SessionProvider me={person(userId)} runtime={runtime} navigate={(to) => went.push(to)}>
        <Probe />
      </SessionProvider>
    </QueryClientProvider>,
  );
  const leave = () => userEvent.click(screen.getByRole('button', { name: 'leave' }));
  return { unmount, leave, went };
}

describe('two people at one browser', () => {
  it('ends the first person\'s sessions before the second sees anything of them', async () => {
    const s = shared();
    const first = shell('ada', s.runtime);
    const sessions = await s.load()();
    await s.typeOffline(sessions, 'ada');
    expect(sessions.unsent().map((doc) => doc.title)).toEqual(['Weekly plan']);
    expect(owners()).toEqual([]);
    first.unmount();

    const second = shell('grace', s.runtime);
    expect(sessions.unsent()).toEqual([]);
    expect(owners()).toEqual([]);
    await second.leave();
    expect(screen.queryByRole('dialog') === null).toBe(true);
    await waitFor(() => expect(second.went).toEqual(['/login']));
  });

  it('finds nothing of the first person when the client arrives after the second signed in', async () => {
    const s = shared();
    leftBehind('ada');
    const first = shell('ada', s.runtime);
    const arrive = s.load();
    first.unmount();
    const second = shell('grace', s.runtime);
    const sessions = await arrive();
    expect(sessions.unsent()).toEqual([]);
    expect(owners()).toEqual([]);

    // What the client holds from here on is the second person's, and stays theirs.
    await s.typeOffline(sessions, 'grace');
    second.unmount();
    shell('grace', s.runtime);
    expect(s.destroyed()).toBe(0);
    expect(sessions.unsent().length).toBe(1);
  });

  it('keeps the sessions and the stored text when the same person signs in again', async () => {
    const s = shared();
    const first = shell('ada', s.runtime);
    const sessions = await s.load()();
    await s.typeOffline(sessions, 'ada');
    await act(() => s.h.advance(300));
    first.unmount();
    shell('ada', s.runtime);
    expect(s.destroyed()).toBe(0);
    expect(sessions.unsent().length).toBe(1);
    expect(owners()).toEqual(['ada']);
  });

  it('deletes nothing for a sign-in whose render React throws away', async () => {
    const s = shared();
    const first = shell('ada', s.runtime);
    const sessions = await s.load()();
    await s.typeOffline(sessions, 'ada');
    await act(() => s.h.advance(300));
    first.unmount();

    const never = new Promise<never>(() => {});
    function Suspends(): null {
      return use(never);
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Suspense fallback={<p>waiting</p>}>
          <SessionProvider me={person('grace')} runtime={s.runtime} navigate={() => {}}>
            <span>inside</span>
          </SessionProvider>
          <Suspends />
        </Suspense>
      </QueryClientProvider>,
    );
    await act(async () => {});
    expect(screen.getByText('waiting') !== null).toBe(true);
    expect(s.destroyed()).toBe(0);
    expect(sessions.unsent().length).toBe(1);
    expect(owners()).toEqual(['ada']);
  });
});

/** Whether closing the page now would bring up the browser's own question. */
function asksOnLeaving(): boolean {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

describe('a clean-up that fails', () => {
  it('ends every session although the first one throws', async () => {
    const s = shared();
    const first = shell('ada', s.runtime);
    const sessions = await s.load()();
    const opened = [sessions.open('ada', 'asset-1', 'Weekly plan'), sessions.open('ada', 'asset-2', 'Budget')];
    await s.settle();
    s.h.room.holdAcks();
    for (const { session, release } of opened) {
      act(() => append(session.getSnapshot().doc!, 0, ' typed'));
      release();
    }
    await s.settle();
    s.tab.setOnline(false);
    s.tab.sockets[0].close = () => {
      throw new Error('broken socket');
    };
    expect(sessions.unsent().length).toBe(2);
    expect(asksOnLeaving()).toBe(true);

    first.unmount();
    shell('grace', s.runtime);
    await act(() => s.h.advance(1_000));
    expect(createUnsentTextStore(sessionStorage).list('ada')).toEqual([]);
    expect(sessions.unsent()).toEqual([]);
    expect(asksOnLeaving()).toBe(false);
  });

  /** The second person signs in over sessions of the first that cannot be ended. */
  async function stuck() {
    const s = shared();
    const first = shell('ada', s.runtime);
    const sessions = await s.load()();
    await s.typeOffline(sessions, 'ada');
    const { destroyAll } = sessions;
    sessions.destroyAll = () => {
      throw new Error('broken');
    };
    first.unmount();
    const second = shell('grace', s.runtime);
    return { s, sessions, second, repair: () => void (sessions.destroyAll = destroyAll) };
  }

  it('still asks about the new person\'s own open document', async () => {
    const { s, sessions, second } = await stuck();
    s.tab.setOnline(true);
    await s.typeOffline(sessions, 'grace');
    // Not in the store yet: only the open session knows of it.
    expect(createUnsentTextStore(sessionStorage).list('grace')).toEqual([]);
    await second.leave();
    expect(screen.queryByRole('dialog')?.textContent ?? '').toContain('Weekly plan');
  });

  it('ends them the next time, as nothing was marked as done', async () => {
    const { s, sessions, second, repair } = await stuck();
    second.unmount();
    repair();
    shell('grace', s.runtime);
    expect(sessions.unsent()).toEqual([]);
  });


  const thrower = () => {
    throw new Error('broken');
  };
  const broken: [string, () => unknown][] = [
    ['a client that throws', thrower],
    ['sessions that throw', () => ({ destroyAll: thrower })],
  ];
  for (const [name, loadedDocSessions] of broken) {
    it(`draws the children and still drops the other person's text with ${name}`, () => {
      leftBehind('ada');
      const runtime = { config: API, loadedDocSessions } as unknown as AppRuntime;
      expect(signIn('grace', runtime)).toEqual([]);
    });
  }

  it('draws the children with a storage that throws', () => {
    const real = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')!;
    const blocked = new Proxy({}, { get: thrower }) as Storage;
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: blocked });
    try {
      shell('grace', createAppRuntime(API, null));
      expect(screen.getByRole('button', { name: 'leave' }) !== null).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'sessionStorage', real);
    }
  });
});

it('asks the server for the same things in the same order as before, and loads no document client', async () => {
  const calls: string[] = [];
  let loads = 0;
  const runtime = createAppRuntime(API, null, {
    fetch: async (input, init) => {
      const path = String(input).split('?')[0];
      calls.push(`${init?.method ?? 'GET'} ${path}`);
      const body = path === '/v1/auth/me' ? ME : { data: [], nextCursor: null };
      return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    },
    importDocSync: () => {
      loads += 1;
      return Promise.reject(new Error('not asked for'));
    },
  });
  function Inner() {
    useEffect(() => void runtime.router.auth.request({ method: 'GET', path: '/v1/inner' }), []);
    return <p>inside</p>;
  }
  function Outer() {
    useEffect(() => void runtime.router.auth.request({ method: 'GET', path: '/v1/outer' }), []);
    return <Inner />;
  }
  render(
    <QueryClientProvider client={appQueryClient}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/', search: '' }}>
        <Outer />
      </SessionGate>
    </QueryClientProvider>,
  );
  await screen.findByText('inside');
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
  expect(calls).toEqual(['GET /v1/auth/me', 'GET /v1/inner', 'GET /v1/outer']);
  expect(loads).toBe(0);
});
