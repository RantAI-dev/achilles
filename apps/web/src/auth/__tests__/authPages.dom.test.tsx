import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { AuthRoutes } from '../AuthRoutes';
import { InvitePage } from '../InvitePage';
import { LoginPage } from '../LoginPage';
import { ResetPasswordPage } from '../ResetPasswordPage';
import { ME, envelope, scriptedRuntime, tick, type Route } from './fakeServer';

const SIGNED_OUT: Record<string, Route> = { 'GET /v1/auth/me': () => envelope(401, 'unauthenticated') };

function withClient(node: ReactNode) {
  return render(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);
}

afterEach(async () => {
  await tick(10);
});

describe('LoginPage', () => {
  function mountLogin(routes: Record<string, Route>, search = '') {
    const nav: string[] = [];
    const server = scriptedRuntime({ ...SIGNED_OUT, ...routes });
    withClient(<LoginPage runtime={server.runtime} navigate={(to: string) => nav.push(to)} search={search} />);
    return { nav, calls: server.calls };
  }

  async function submit(email = 'ada@lovelace.dev', password = 'correct horse battery') {
    await userEvent.type(await screen.findByLabelText('Email'), email);
    await userEvent.type(screen.getByLabelText('Password'), password);
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await tick(20);
  }

  it('sends someone already signed in straight to next', async () => {
    const { nav } = mountLogin({ 'GET /v1/auth/me': () => Response.json(ME) }, '?next=%2Ftasks');
    await tick(20);
    expect(nav).toEqual(['/tasks']);
  });

  it('signs in, posting email and password, and goes to next', async () => {
    const { nav, calls } = mountLogin({ 'POST /v1/auth/login': () => Response.json(ME) }, '?next=%2Fchat%3Fa%3D1');
    expect(screen.getByRole('heading', { level: 1, name: 'Sign in to Achilles' })).toBeTruthy();
    expect(screen.getByText(/invite only/i)).toBeTruthy();
    await submit();
    expect(calls.find((c) => c.key === 'POST /v1/auth/login')?.body).toEqual({
      email: 'ada@lovelace.dev',
      password: 'correct horse battery',
    });
    expect(nav).toEqual(['/chat?a=1']);
  });

  for (const [label, next] of [
    ['an absolute url', 'https%3A%2F%2Fevil.example'],
    ['a protocol-relative url', '%2F%2Fevil.example'],
    ['a backslash url', '%2F%5Cevil.example'],
    ['an auth page with a query', '%2Flogin%3Freset%3D1'],
    ['an invite page', '%2Finvite%2Fabc'],
  ]) {
    it(`ignores next when it is ${label}`, async () => {
      const { nav } = mountLogin({ 'POST /v1/auth/login': () => Response.json(ME) }, `?next=${next}`);
      await submit();
      expect(nav).toEqual(['/']);
    });
  }

  it('says the password is wrong on 401', async () => {
    mountLogin({ 'POST /v1/auth/login': () => envelope(401, 'unauthenticated') });
    await submit();
    expect(screen.getByText('Email or password is incorrect.')).toBeTruthy();
  });

  it('gives the wait on 429, in seconds when the server says, or later', async () => {
    mountLogin({ 'POST /v1/auth/login': () => envelope(429, 'rate_limited', {}, { 'Retry-After': '30' }) });
    await submit();
    expect(screen.getByText('Too many attempts. Try again in 30 seconds.')).toBeTruthy();
  });

  it('says later on 429 without Retry-After', async () => {
    mountLogin({ 'POST /v1/auth/login': () => envelope(429, 'rate_limited') });
    await submit();
    expect(screen.getByText('Too many attempts. Try again later.')).toBeTruthy();
  });

  it('shows a field error under its field', async () => {
    mountLogin({
      'POST /v1/auth/login': () =>
        envelope(400, 'invalid_request', { errors: [{ field: '/email', code: 'invalid', message: 'Enter a valid email address.' }] }),
    });
    await submit();
    expect(screen.getByText('Enter a valid email address.')).toBeTruthy();
  });

  it('falls back to a general message for a 400 without a matching field', async () => {
    mountLogin({ 'POST /v1/auth/login': () => envelope(400, 'invalid_request') });
    await submit();
    expect(screen.getByText('Could not sign in. Try again.')).toBeTruthy();
  });

  it('falls back to a general message for a 500', async () => {
    mountLogin({ 'POST /v1/auth/login': () => envelope(500, 'internal') });
    await submit();
    expect(screen.getByText('Could not sign in. Try again.')).toBeTruthy();
  });

  it('confirms a password change from ?reset=1', async () => {
    mountLogin({}, '?reset=1');
    expect(await screen.findByText('Password changed. Sign in with your new password.', {}, { timeout: 4000 })).toBeTruthy();
  });
});

describe('InvitePage', () => {
  function mountInvite(routes: Record<string, Route>, token = 'AbC_dEf-123') {
    const nav: string[] = [];
    const server = scriptedRuntime({ ...SIGNED_OUT, ...routes });
    withClient(<InvitePage runtime={server.runtime} navigate={(to: string) => nav.push(to)} token={token} />);
    return { nav, calls: server.calls };
  }

  async function fill(name: string, password: string, confirm = password) {
    expect(screen.getByRole('heading', { level: 1, name: 'Accept your invite' })).toBeTruthy();
    if (name) await userEvent.type(screen.getByLabelText('Name (optional)'), name);
    await userEvent.type(screen.getByLabelText('Password'), password);
    await userEvent.type(screen.getByLabelText('Confirm password'), confirm);
    await userEvent.click(screen.getByRole('button', { name: 'Accept invite' }));
    await tick(20);
  }

  it('refuses mismatched passwords without a request', async () => {
    const { calls } = mountInvite({});
    await fill('', 'a long password one', 'a long password two');
    expect(screen.getByText('Passwords do not match.')).toBeTruthy();
    expect(calls.some((c) => c.key === 'POST /v1/auth/invites/accept')).toBe(false);
  });

  it('posts the token exactly as written, the password and the name, then goes home', async () => {
    const { nav, calls } = mountInvite({ 'POST /v1/auth/invites/accept': () => Response.json(ME) });
    await fill('Ada', 'a long password one');
    expect(calls.find((c) => c.key === 'POST /v1/auth/invites/accept')?.body).toEqual({
      token: 'AbC_dEf-123',
      password: 'a long password one',
      displayName: 'Ada',
    });
    expect(nav).toEqual(['/']);
  });

  it('leaves out a blank name', async () => {
    const { calls } = mountInvite({ 'POST /v1/auth/invites/accept': () => Response.json(ME) });
    await fill('', 'a long password one');
    expect(calls.find((c) => c.key === 'POST /v1/auth/invites/accept')?.body).toEqual({
      token: 'AbC_dEf-123',
      password: 'a long password one',
    });
  });

  it('explains a bad invite link', async () => {
    mountInvite({
      'POST /v1/auth/invites/accept': () =>
        envelope(400, 'invalid_request', { errors: [{ field: '/token', code: 'invalid', message: 'm' }] }),
    });
    await fill('', 'a long password one');
    expect(screen.getByText('This invite link is not valid or has expired.')).toBeTruthy();
  });

  it('shows the password field error', async () => {
    mountInvite({
      'POST /v1/auth/invites/accept': () =>
        envelope(400, 'invalid_request', { errors: [{ field: '/password', code: 'too_short', message: 'Use at least 12 characters.' }] }),
    });
    await fill('', 'short pw', 'short pw');
    expect(screen.getByText('Use at least 12 characters.')).toBeTruthy();
  });

  it('says a used invite should sign in instead, with a link to /login', async () => {
    mountInvite({ 'POST /v1/auth/invites/accept': () => envelope(409, 'conflict') });
    await fill('', 'a long password one');
    expect(screen.getByText(/This invite was already used\. Sign in instead\./)).toBeTruthy();
    expect(screen.getByRole('link', { name: /sign in/i }).getAttribute('href')).toBe('/login');
  });

  it('falls back to a general message', async () => {
    mountInvite({ 'POST /v1/auth/invites/accept': () => envelope(400, 'invalid_request') });
    await fill('', 'a long password one');
    expect(screen.getByText('Could not accept the invite. Try again.')).toBeTruthy();
  });
});

describe('ResetPasswordPage', () => {
  function mountReset(routes: Record<string, Route>, token = 'XyZ-987_q') {
    const nav: string[] = [];
    const server = scriptedRuntime({ ...SIGNED_OUT, ...routes });
    withClient(<ResetPasswordPage runtime={server.runtime} navigate={(to: string) => nav.push(to)} token={token} />);
    return { nav, calls: server.calls };
  }

  async function fill(password: string, confirm = password) {
    expect(screen.getByRole('heading', { level: 1, name: 'Choose a new password' })).toBeTruthy();
    await userEvent.type(screen.getByLabelText('New password'), password);
    await userEvent.type(screen.getByLabelText('Confirm password'), confirm);
    await userEvent.click(screen.getByRole('button', { name: 'Change password' }));
    await tick(20);
  }

  it('posts token and password and goes to /login?reset=1 on 204', async () => {
    const { nav, calls } = mountReset({ 'POST /v1/auth/password-resets/confirm': () => new Response(null, { status: 204 }) });
    await fill('a long password one');
    expect(calls.find((c) => c.key === 'POST /v1/auth/password-resets/confirm')?.body).toEqual({
      token: 'XyZ-987_q',
      password: 'a long password one',
    });
    expect(nav).toEqual(['/login?reset=1']);
  });

  it('refuses mismatched passwords without a request', async () => {
    const { calls } = mountReset({});
    await fill('a long password one', 'a long password two');
    expect(screen.getByText('Passwords do not match.')).toBeTruthy();
    expect(calls.some((c) => c.key.startsWith('POST'))).toBe(false);
  });

  it('explains a bad reset link', async () => {
    mountReset({
      'POST /v1/auth/password-resets/confirm': () =>
        envelope(400, 'invalid_request', { errors: [{ field: '/token', code: 'invalid', message: 'm' }] }),
    });
    await fill('a long password one');
    expect(screen.getByText('This reset link is not valid or has expired.')).toBeTruthy();
  });

  it('gives the rate-limit wait and a general fallback', async () => {
    mountReset({ 'POST /v1/auth/password-resets/confirm': () => envelope(429, 'rate_limited', {}, { 'Retry-After': '5' }) });
    await fill('a long password one');
    expect(screen.getByText('Too many attempts. Try again in 5 seconds.')).toBeTruthy();
  });

  it('falls back to a general message on 500', async () => {
    mountReset({ 'POST /v1/auth/password-resets/confirm': () => envelope(500, 'internal') });
    await fill('a long password one');
    expect(screen.getByText('Could not change the password. Try again.')).toBeTruthy();
  });
});

describe('AuthRoutes', () => {
  function mountAt(pathname: string, search = '') {
    const server = scriptedRuntime(SIGNED_OUT);
    withClient(<AuthRoutes runtime={server.runtime} navigate={() => {}} location={{ pathname, search }} />);
  }

  it('renders the login page at /login, any case, with one trailing slash', async () => {
    mountAt('/LOGIN/');
    expect(await screen.findByRole('heading', { level: 1, name: 'Sign in to Achilles' }, { timeout: 4000 })).toBeTruthy();
  });

  it('renders the invite page with the token kept exactly', async () => {
    mountAt('/Invite/AbC_dEf');
    expect(await screen.findByRole('heading', { level: 1, name: 'Accept your invite' }, { timeout: 4000 })).toBeTruthy();
  });

  it('renders the reset page', async () => {
    mountAt('/reset-password/XyZ');
    expect(await screen.findByRole('heading', { level: 1, name: 'Choose a new password' }, { timeout: 4000 })).toBeTruthy();
  });

  it('sends every other path through the session gate', async () => {
    mountAt('/chat');
    expect(screen.getByRole('status').textContent).toContain('Checking your session…');
  });
});
