import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AppRuntime } from '../../api/runtime';
import { registerStoreReset } from '../../store/resetRegistry';
import { useAchilles } from '../../store/AchillesContext';
import { expectAbsent } from '../../test/expectAbsent';
import { SessionGate } from '../SessionGate';
import { useSession } from '../SessionContext';
import { ME, envelope, scriptedRuntime, tick } from './fakeServer';

function Probe() {
  const { currentUser, organization } = useAchilles();
  const { signOut } = useSession();
  return (
    <div>
      <p>user:{currentUser.name}</p>
      <p>org:{organization.name}</p>
      <button type="button" onClick={() => void signOut()}>
        probe sign out
      </button>
    </div>
  );
}

function mount(runtime: AppRuntime, pathname = '/chat', search = '') {
  const nav: string[] = [];
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <SessionGate runtime={runtime} navigate={(to: string) => nav.push(to)} location={{ pathname, search }}>
        <Probe />
      </SessionGate>
    </QueryClientProvider>
  );
  return { nav, client };
}

afterEach(async () => {
  await tick(10);
});

describe('SessionGate', () => {
  it('shows a status while /me is pending', async () => {
    let release: (r: Response) => void = () => {};
    const { runtime } = scriptedRuntime({ 'GET /v1/auth/me': () => new Promise<Response>((r) => (release = r)) });
    mount(runtime);
    expect(screen.getByRole('status').textContent).toContain('Checking your session…');
    release(Response.json(ME));
    expect(await screen.findByText('user:Ada Lovelace', {}, { timeout: 4000 })).toBeTruthy();
  });

  it('sends a 401 to /login with the path and query as next, and never mounts the workspace', async () => {
    const { runtime } = scriptedRuntime({ 'GET /v1/auth/me': () => envelope(401, 'unauthenticated') });
    const { nav } = mount(runtime, '/chat', '?channel=a b');
    await waitFor(() => expect(nav).not.toEqual([]), { timeout: 4000 });
    await tick(20); // a second navigation would arrive here
    expect(nav).toEqual(['/login?next=%2Fchat%3Fchannel%3Da%20b']);
    expectAbsent(screen.queryByText(/^user:/));
  });

  it('hydrates the workspace from /me and hands its capabilities to the runtime', async () => {
    const { runtime } = scriptedRuntime({ 'GET /v1/auth/me': () => Response.json(ME) }, { migrated: ['chat'] });
    expect(runtime.route('chat')).toBe('hidden');
    mount(runtime);
    expect(await screen.findByText('user:Ada Lovelace', {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByText('org:Analytical Engines')).toBeTruthy();
    expect(runtime.route('chat')).toBe('api');
  });

  it('offers Retry when the server cannot be reached, and renders the workspace once it answers', async () => {
    let up = false;
    const { runtime } = scriptedRuntime({
      'GET /v1/auth/me': () => (up ? Response.json(ME) : envelope(503, 'unavailable')),
    });
    const { nav } = mount(runtime);
    expect(await screen.findByText('Could not reach the server.', {}, { timeout: 4000 })).toBeTruthy();
    up = true;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('user:Ada Lovelace', {}, { timeout: 4000 })).toBeTruthy();
    expect(nav).toEqual([]);
  });

  it('signs out even when the logout request fails: clears every store, drops /me, goes to /login', async () => {
    const { runtime, calls } = scriptedRuntime({
      'GET /v1/auth/me': () => Response.json(ME),
      'POST /v1/auth/logout': () => envelope(500, 'internal'),
    });
    const { nav, client } = mount(runtime);
    await screen.findByText('user:Ada Lovelace', {}, { timeout: 4000 });
    let resets = 0;
    const off = registerStoreReset(() => resets++);
    await userEvent.click(screen.getByRole('button', { name: 'probe sign out' }));
    await waitFor(() => expect(nav).not.toEqual([]), { timeout: 4000 });
    await tick(20); // a second navigation would arrive here
    off();
    expect(calls.map((c) => c.key)).toContain('POST /v1/auth/logout');
    expect(resets).toBe(1);
    expect(client.getQueryData(['auth', 'me'])).toBeUndefined();
    expect(nav).toEqual(['/login']);
  });
});
