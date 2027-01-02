// What an older version left in this tab goes before anyone else uses it: at the start of a
// session, at a change of person, at sign-out and when a session ends without a click.
import '@testing-library/react';
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApiConfig } from '../../api/config';
import { createAppRuntime } from '../../api/runtime';
import { resetAllStores } from '../../store/resetRegistry';
import { clearLegacyEditorText } from '../clearLegacyEditorText';
import { useSession } from '../SessionContext';
import { SessionProvider } from '../SessionProvider';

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
function mountSession(userId: string, options: { logoutFails?: boolean; went?: string[] } = {}) {
  const seen: [string, string[]][] = [];
  const runtime = createAppRuntime(API, null, {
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

  it('clears when the session ends without a click', () => {
    const session = mountSession('ada');
    seedLegacy();
    // The keys seeded after the start are still there until the session goes.
    expect(legacyKeysLeft().length).toBe(2);
    session.unmount();
    expect(legacyKeysLeft()).toEqual([]);
    expect(localStorage.getItem('achilles.docEditor') === null).toBe(true);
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
