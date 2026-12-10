import { afterEach, describe, expect, it } from 'bun:test';
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { registerStoreReset } from '../../store/resetRegistry';
import { InvitePage } from '../InvitePage';
import { LoginPage } from '../LoginPage';
import { ResetPasswordPage } from '../ResetPasswordPage';
import { useSession } from '../SessionContext';
import { SessionGate } from '../SessionGate';
import { ME, envelope, scriptedRuntime, tick, type Route } from './fakeServer';

const SIGNED_OUT: Record<string, Route> = { 'GET /v1/auth/me': () => envelope(401, 'unauthenticated') };

afterEach(async () => {
  await tick(10);
});

describe('useSession default outside provider', () => {
  it('returns null me and a no-op signOut', async () => {
    let seenMe: unknown = 'unset';
    let signOutRef: (() => Promise<void>) | null = null;
    function BareProbe() {
      const { me, signOut } = useSession();
      seenMe = me;
      signOutRef = signOut;
      return <span>bare</span>;
    }
    render(<BareProbe />);
    expect(seenMe).toBeNull();
    await expect(signOutRef!()).resolves.toBeUndefined();
  });
});

describe('SessionGate edge cases', () => {
  it('memoises dataSource on me.user.id across /me refetches', async () => {
    let callCount = 0;
    const { runtime } = scriptedRuntime({
      'GET /v1/auth/me': () => {
        callCount += 1;
        return Response.json({
          ...ME,
          user: { ...ME.user, displayName: callCount === 1 ? 'Ada One' : 'Ada Two' },
        });
      },
    });
    const origCreate = runtime.createDataSource.bind(runtime);
    let sourceCreations = 0;
    runtime.createDataSource = (me) => {
      sourceCreations += 1;
      return origCreate(me);
    };

    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/', search: '' }}>
          <span>ready</span>
        </SessionGate>
      </QueryClientProvider>
    );
    await screen.findByText('ready', {}, { timeout: 4000 });
    expect(sourceCreations).toBe(1);

    await client.refetchQueries({ queryKey: ['auth', 'me'] });
    expect(sourceCreations).toBe(1);
  });

  it('keeps the shell mounted when a /me refetch fails after a session was loaded', async () => {
    let fail = false;
    const { runtime } = scriptedRuntime({
      'GET /v1/auth/me': () => (fail ? envelope(503, 'unavailable') : Response.json(ME)),
    });
    let mounts = 0;
    function MountProbe() {
      const [id] = useState(() => (mounts += 1));
      return <span>shell {id}</span>;
    }
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/', search: '' }}>
          <MountProbe />
        </SessionGate>
      </QueryClientProvider>
    );
    await screen.findByText('shell 1', {}, { timeout: 4000 });

    fail = true;
    await client.refetchQueries({ queryKey: ['auth', 'me'] });
    await tick(10);
    expect(screen.queryByText('Could not reach the server.')).toBeNull();
    expect(screen.getByText('shell 1')).toBeTruthy();
    expect(mounts).toBe(1);
  });

  it('still sends a loaded session to /login when a /me refetch returns 401', async () => {
    let signedOut = false;
    const { runtime } = scriptedRuntime({
      'GET /v1/auth/me': () => (signedOut ? envelope(401, 'unauthenticated') : Response.json(ME)),
    });
    const navigations: string[] = [];
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <SessionGate runtime={runtime} navigate={(to) => navigations.push(to)} location={{ pathname: '/chat', search: '' }}>
          <span>ready</span>
        </SessionGate>
      </QueryClientProvider>
    );
    await screen.findByText('ready', {}, { timeout: 4000 });

    signedOut = true;
    await client.refetchQueries({ queryKey: ['auth', 'me'] });
    await tick(10);
    expect(navigations).toEqual(['/login?next=%2Fchat']);
  });

  it('clears stores, removes /me and navigates to /login on successful signOut', async () => {
    const { runtime, calls } = scriptedRuntime({
      'GET /v1/auth/me': () => Response.json(ME),
      'POST /v1/auth/logout': () => new Response(null, { status: 204 }),
    });
    function SignOutProbe() {
      const { me, signOut } = useSession();
      return (
        <button type="button" onClick={() => void signOut()}>
          sign out {me?.user.displayName}
        </button>
      );
    }
    const nav: string[] = [];
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <SessionGate runtime={runtime} navigate={(to) => nav.push(to)} location={{ pathname: '/', search: '' }}>
          <SignOutProbe />
        </SessionGate>
      </QueryClientProvider>
    );

    const btn = await screen.findByRole('button', { name: 'sign out Ada Lovelace' }, { timeout: 4000 });
    let resets = 0;
    const off = registerStoreReset(() => resets++);
    await userEvent.click(btn);
    await tick(20);
    off();

    expect(calls.map((c) => c.key)).toContain('POST /v1/auth/logout');
    expect(resets).toBe(1);
    expect(client.getQueryData(['auth', 'me'])).toBeUndefined();
    expect(nav).toEqual(['/login']);
  });
});

describe('Auth page accessibility and extra branches', () => {
  it('links field errors with aria-describedby and puts role="alert" on form errors in LoginPage', async () => {
    const server = scriptedRuntime({
      ...SIGNED_OUT,
      'POST /v1/auth/login': () =>
        envelope(400, 'invalid_request', {
          errors: [{ field: '/password', code: 'invalid', message: 'Password is required.' }],
        }),
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <LoginPage runtime={server.runtime} navigate={() => {}} search="" />
      </QueryClientProvider>
    );
    await userEvent.type(screen.getByLabelText('Email'), 'ada@lovelace.dev');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await tick(20);

    const pwInput = screen.getByLabelText('Password');
    const errEl = screen.getByText('Password is required.');
    expect(pwInput.getAttribute('aria-invalid')).toBe('true');
    expect(pwInput.getAttribute('aria-describedby')).toBe(errEl.id);
  });

  it('handles /displayName field errors and 429 rate limiting on InvitePage, and navigates on conflict link click', async () => {
    let attempt = 0;
    const nav: string[] = [];
    const server = scriptedRuntime({
      ...SIGNED_OUT,
      'POST /v1/auth/invites/accept': () => {
        attempt += 1;
        if (attempt === 1) {
          return envelope(400, 'invalid_request', {
            errors: [{ field: '/displayName', code: 'too_long', message: 'Name is too long.' }],
          });
        }
        if (attempt === 2) {
          return envelope(429, 'rate_limited', {}, { 'Retry-After': '12' });
        }
        return envelope(409, 'conflict');
      },
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <InvitePage runtime={server.runtime} navigate={(to) => nav.push(to)} token="tok" />
      </QueryClientProvider>
    );

    await userEvent.type(screen.getByLabelText('Name (optional)'), 'Ada');
    await userEvent.type(screen.getByLabelText('Password'), 'a long password one');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'a long password one');
    await userEvent.click(screen.getByRole('button', { name: 'Accept invite' }));
    await tick(20);

    // A response renders after the tick only on an idle machine, so wait for each result.
    const nameErr = await screen.findByText('Name is too long.');
    const nameInput = screen.getByLabelText('Name (optional)');
    expect(nameInput.getAttribute('aria-describedby')).toBe(nameErr.id);

    await userEvent.click(screen.getByRole('button', { name: 'Accept invite' }));
    await tick(20);
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('Too many attempts. Try again in 12 seconds.')
    );

    await userEvent.click(screen.getByRole('button', { name: 'Accept invite' }));
    await tick(20);
    await userEvent.click(await screen.findByRole('link', { name: /sign in/i }));
    expect(nav).toEqual(['/login']);
  }, 15000); // userEvent.type renders once per key; three fields took over 5 s at load 30.

  it('handles /password field errors, 429 without Retry-After, and generic 400 on ResetPasswordPage', async () => {
    let attempt = 0;
    const server = scriptedRuntime({
      ...SIGNED_OUT,
      'POST /v1/auth/password-resets/confirm': () => {
        attempt += 1;
        if (attempt === 1) {
          return envelope(400, 'invalid_request', {
            errors: [{ field: '/password', code: 'too_short', message: 'Use 12+ characters.' }],
          });
        }
        if (attempt === 2) {
          return envelope(429, 'rate_limited');
        }
        return envelope(400, 'invalid_request');
      },
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ResetPasswordPage runtime={server.runtime} navigate={() => {}} token="tok" />
      </QueryClientProvider>
    );

    await userEvent.type(screen.getByLabelText('New password'), 'short');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'short');
    await userEvent.click(screen.getByRole('button', { name: 'Change password' }));
    await tick(20);

    const pwInput = screen.getByLabelText('New password');
    const pwErr = screen.getByText('Use 12+ characters.');
    expect(pwInput.getAttribute('aria-describedby')).toBe(pwErr.id);

    await userEvent.click(screen.getByRole('button', { name: 'Change password' }));
    await tick(20);
    expect(screen.getByRole('alert').textContent).toBe('Too many attempts. Try again later.');

    await userEvent.click(screen.getByRole('button', { name: 'Change password' }));
    await tick(20);
    expect(screen.getByRole('alert').textContent).toBe('Could not change the password. Try again.');
  });
});
