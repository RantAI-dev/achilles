// What an older version left in this tab goes before anyone else uses it: at the start of a
// session, at a change of person, at sign-out and when a session ends without a click.
import '@testing-library/react';
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Suspense, use, useEffect } from 'react';
import type { ApiConfig } from '../../api/config';
import { createAppRuntime } from '../../api/runtime';
import { createDemoRuntime } from '../../demo';
import { resetAllStores } from '../../store/resetRegistry';
import { clearLegacyEditorText } from '../clearLegacyEditorText';
import { SessionGate } from '../SessionGate';
import { useSession } from '../SessionContext';
import { SessionProvider } from '../SessionProvider';
import { createUnauthorizedHandler } from '../unauthorized';
import { ME, envelope, scriptedRuntime } from './fakeServer';

const API: ApiConfig = { mode: 'api', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' };
const UPLOAD_KEY = 'achilles:drive-upload:ada:org-1:blob-1';

afterEach(() => {
  cleanup();
  resetAllStores();
  sessionStorage.clear();
  localStorage.clear();
});

function seedLegacy() {
  sessionStorage.setItem('achilles.docSync.unsent:ada:asset-1:page-1', 'ada text');
  sessionStorage.setItem('achilles.docSync.unsent:grace:asset-2:page-1', 'grace text');
  sessionStorage.setItem(UPLOAD_KEY, 'upload record');
  sessionStorage.setItem('achilles.docSync.unsent', 'not a legacy key');
  localStorage.setItem('achilles.docEditor', 'on');
  localStorage.setItem('achilles.sheetEditor', 'on');
  localStorage.setItem('achilles.slideEditor', 'on');
  localStorage.setItem('achilles.otherChoice', 'on');
}

function legacyKeysLeft(): string[] {
  const keys: string[] = [];
  for (let i = 0; i < sessionStorage.length; i += 1) {
    const key = sessionStorage.key(i);
    if (key?.startsWith('achilles.docSync.unsent:')) keys.push(key);
  }
  return keys;
}

const person = (userId: string) =>
  ({ capabilities: [], organization: { id: 'org-1' }, user: { id: userId } }) as unknown as Parameters<
    typeof SessionProvider
  >[0]['me'];

/** The legacy keys each render of the inside could still read, named by the session person. */
function mountSession(userId: string, options: { logoutFails?: boolean; went?: string[]; demo?: boolean } = {}) {
  const seen: [string, string[]][] = [];
  const config: ApiConfig = options.demo ? { ...API, mode: 'demo' } : API;
  const runtime = createAppRuntime(config, options.demo ? createDemoRuntime() : null, {
    fetch: async () => {
      if (options.logoutFails) throw new Error('logout unreachable');
      return new Response(null, { status: 204 });
    },
  });
  function Inside() {
    const { me, signOut } = useSession();
    let keys: string[] = [];
    try {
      keys = legacyKeysLeft();
    } catch {}
    seen.push([me!.user.id, keys]);
    return (
      <button type="button" onClick={() => void signOut()}>
        leave
      </button>
    );
  }
  const app = (forUser: string) => (
    <QueryClientProvider client={new QueryClient()}>
      <SessionProvider me={person(forUser)} runtime={runtime} navigate={(to) => options.went?.push(to)}>
        <Inside />
      </SessionProvider>
    </QueryClientProvider>
  );
  const mounted = render(app(userId));
  return { ...mounted, seen, rerenderFor: (next: string) => mounted.rerender(app(next)) };
}

describe('clearLegacyEditorText', () => {
  it('removes the legacy keys and touches no other key', () => {
    seedLegacy();
    clearLegacyEditorText();
    expect(legacyKeysLeft()).toEqual([]);
    expect(sessionStorage.getItem(UPLOAD_KEY)).toBe('upload record');
    expect(sessionStorage.getItem('achilles.docSync.unsent')).toBe('not a legacy key');
    expect(localStorage.getItem('achilles.docEditor') === null).toBe(true);
    expect(localStorage.getItem('achilles.sheetEditor') === null).toBe(true);
    expect(localStorage.getItem('achilles.slideEditor') === null).toBe(true);
    expect(localStorage.getItem('achilles.otherChoice')).toBe('on');
  });

  it('does not throw when the session storage throws, and still clears the choices', () => {
    seedLegacy();
    const real = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')!;
    const blocked = new Proxy(
      {},
      {
        get: () => {
          throw new Error('blocked');
        },
      }
    ) as Storage;
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: blocked });
    try {
      clearLegacyEditorText();
    } finally {
      Object.defineProperty(globalThis, 'sessionStorage', real);
    }
    expect(localStorage.getItem('achilles.docEditor') === null).toBe(true);
    expect(localStorage.getItem('achilles.sheetEditor') === null).toBe(true);
    expect(localStorage.getItem('achilles.slideEditor') === null).toBe(true);
  });

  it('does not throw when the local storage throws, and still clears the session keys', () => {
    seedLegacy();
    const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        removeItem: () => {
          throw new Error('blocked');
        },
      },
    });
    try {
      clearLegacyEditorText();
    } finally {
      Object.defineProperty(globalThis, 'localStorage', real);
    }
    expect(legacyKeysLeft()).toEqual([]);
  });
});

describe('the start of a session', () => {
  it('clears the legacy keys before anything inside renders, and keeps the upload record', () => {
    seedLegacy();
    const { seen } = mountSession('ada');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(([, keys]) => keys.length === 0)).toBe(true);
    expect(legacyKeysLeft()).toEqual([]);
    expect(localStorage.getItem('achilles.docEditor') === null).toBe(true);
    expect(sessionStorage.getItem(UPLOAD_KEY)).toBe('upload record');
  });

  it('draws the children although the storage throws', () => {
    const real = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')!;
    const blocked = new Proxy(
      {},
      {
        get: () => {
          throw new Error('blocked');
        },
      }
    ) as Storage;
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: blocked });
    try {
      mountSession('ada');
      expect(screen.getByRole('button', { name: 'leave' }) !== null).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'sessionStorage', real);
    }
  });

  it('clears again for the next person in the same tab, before they see anything', () => {
    const first = mountSession('ada');
    seedLegacy();
    first.unmount();
    cleanup();
    const second = mountSession('grace');
    expect(second.seen[0]).toEqual(['grace', []]);
    expect(legacyKeysLeft()).toEqual([]);
  });

  it('clears when the person in this tab changes, before the new person sees anything', async () => {
    const session = mountSession('ada');
    expect(await screen.findByRole('button', { name: 'leave' })).toBeTruthy();
    seedLegacy();
    await act(async () => session.rerenderFor('grace'));
    const graceRenders = session.seen.filter(([who]) => who === 'grace');
    expect(graceRenders.length).toBeGreaterThan(0);
    expect(graceRenders.every(([, keys]) => keys.length === 0)).toBe(true);
    expect(legacyKeysLeft()).toEqual([]);
    expect(sessionStorage.getItem(UPLOAD_KEY)).toBe('upload record');
  });

  it('keeps the open app mounted when the demo changes its person', async () => {
    const session = mountSession('ada', { demo: true });
    const before = screen.getByRole('button', { name: 'leave' });
    seedLegacy();
    await act(async () => session.rerenderFor('grace'));
    expect(screen.getByRole('button', { name: 'leave' }) === before).toBe(true);
    expect(legacyKeysLeft()).toEqual([]);
  });

  it('deletes nothing for a render React throws away', async () => {
    seedLegacy();
    const never = new Promise<never>(() => {});
    function Suspends(): null {
      return use(never);
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Suspense fallback={<p>waiting</p>}>
          <SessionProvider
            me={person('grace')}
            runtime={createAppRuntime(API, null, {
              fetch: async () => new Response(null, { status: 204 }),
            })}
            navigate={() => {}}
          >
            <span>inside</span>
          </SessionProvider>
          <Suspends />
        </Suspense>
      </QueryClientProvider>
    );
    await act(async () => {});
    expect(screen.getByText('waiting') !== null).toBe(true);
    expect(legacyKeysLeft().length).toBe(2);
    expect(localStorage.getItem('achilles.docEditor')).toBe('on');
  });
  it('clears on a page load whose /me answers 401, before going to login, and keeps the upload record', async () => {
    seedLegacy();
    const { runtime } = scriptedRuntime({ 'GET /v1/auth/me': () => envelope(401, 'unauthenticated') });
    const nav: string[] = [];
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionGate runtime={runtime} navigate={(to) => nav.push(to)} location={{ pathname: '/', search: '' }}>
          <p>inside</p>
        </SessionGate>
      </QueryClientProvider>
    );
    await waitFor(() => expect(nav).toEqual(['/login?next=%2F']));
    expect(legacyKeysLeft()).toEqual([]);
    expect(localStorage.getItem('achilles.docEditor') === null).toBe(true);
    expect(localStorage.getItem('achilles.sheetEditor') === null).toBe(true);
    expect(localStorage.getItem('achilles.slideEditor') === null).toBe(true);
    expect(sessionStorage.getItem(UPLOAD_KEY)).toBe('upload record');
  });

  it('clears when a loaded session’s next /me answers 401', async () => {
    let expired = false;
    const { runtime } = scriptedRuntime({
      'GET /v1/auth/me': () => (expired ? envelope(401, 'unauthenticated') : Response.json(ME)),
    });
    const nav: string[] = [];
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <SessionGate runtime={runtime} navigate={(to) => nav.push(to)} location={{ pathname: '/', search: '' }}>
          <p>inside</p>
        </SessionGate>
      </QueryClientProvider>
    );
    expect(await screen.findByText('inside')).toBeTruthy();
    seedLegacy();
    expect(legacyKeysLeft().length).toBe(2);
    expired = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['auth', 'me'] });
    });
    await waitFor(() => expect(nav).toEqual(['/login?next=%2F']));
    expect(legacyKeysLeft()).toEqual([]);
    expect(localStorage.getItem('achilles.docEditor') === null).toBe(true);
  });

  it('clears when a feature request answers 401 through the unauthorized handler', async () => {
    seedLegacy();
    const nav: string[] = [];
    const onUnauthorized = createUnauthorizedHandler({
      queryClient: new QueryClient(),
      navigate: (to) => nav.push(to),
      getLocation: () => ({ pathname: '/workspace', search: '' }),
    });
    const runtime = createAppRuntime(API, null, {
      fetch: async () => envelope(401, 'unauthenticated'),
      onUnauthorized,
      migrated: ['chat'],
    });
    runtime.setCapabilities(['chat']);
    await expect(
      runtime.router.forFeature('chat').request({ method: 'GET', path: '/v1/chat/channels' })
    ).rejects.toThrow();
    expect(legacyKeysLeft()).toEqual([]);
    expect(localStorage.getItem('achilles.docEditor') === null).toBe(true);
    expect(nav).toEqual(['/login?next=%2Fworkspace']);
  });
});

describe('signing out', () => {
  it('clears the legacy keys, leaves, and asks nothing', async () => {
    const went: string[] = [];
    mountSession('ada', { went });
    seedLegacy();
    await userEvent.click(screen.getByRole('button', { name: 'leave' }));
    expect(screen.queryByRole('dialog') === null).toBe(true);
    await waitFor(() => expect(went).toEqual(['/login']));
    expect(legacyKeysLeft()).toEqual([]);
    expect(localStorage.getItem('achilles.docEditor') === null).toBe(true);
    expect(localStorage.getItem('achilles.sheetEditor') === null).toBe(true);
    expect(localStorage.getItem('achilles.slideEditor') === null).toBe(true);
  });

  it('clears the legacy keys also when the logout request fails', async () => {
    const went: string[] = [];
    mountSession('ada', { went, logoutFails: true });
    seedLegacy();
    await userEvent.click(screen.getByRole('button', { name: 'leave' }));
    await waitFor(() => expect(went).toEqual(['/login']));
    expect(legacyKeysLeft()).toEqual([]);
    expect(localStorage.getItem('achilles.docEditor') === null).toBe(true);
  });
});

it('asks the server for the same things in the same order at the start of a session, and clears before the inside asks', async () => {
  seedLegacy();
  const calls: string[] = [];
  const runtime = createAppRuntime(API, null, {
    fetch: async (input, init) => {
      const path = String(input).split('?')[0];
      calls.push(`${init?.method ?? 'GET'} ${path} legacy=${legacyKeysLeft().length}`);
      const body = path === '/v1/auth/me' ? ME : { data: [], nextCursor: null };
      return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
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
    <QueryClientProvider client={new QueryClient()}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/', search: '' }}>
        <Outer />
      </SessionGate>
    </QueryClientProvider>
  );
  await screen.findByText('inside');
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
  expect(calls).toEqual(['GET /v1/auth/me legacy=2', 'GET /v1/inner legacy=0', 'GET /v1/outer legacy=0']);
});
