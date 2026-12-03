import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { createAppRuntime } from '../../api/runtime';
import { registerStoreReset, resetAllStores } from '../../store/resetRegistry';
import { loginPathFor, matchAuthRoute, safeNextPath } from '../paths';
import { ME_QUERY_KEY, queryClient as moduleQueryClient } from '../queryClient';
import { createUnauthorizedHandler } from '../unauthorized';
import { API_ONLY, ME, envelope } from './fakeServer';

describe('auth paths', () => {
  it('matches /login, /invite/:token and /reset-password/:token with case-insensitive prefixes and optional trailing slash', () => {
    expect(matchAuthRoute('/login')).toEqual({ kind: 'login' });
    expect(matchAuthRoute('/LOGIN/')).toEqual({ kind: 'login' });
    expect(matchAuthRoute('/login/extra')).toBeNull();
    expect(matchAuthRoute('/login//')).toBeNull();

    expect(matchAuthRoute('/invite/AbC_dEf-123')).toEqual({
      kind: 'invite',
      token: 'AbC_dEf-123',
    });
    expect(matchAuthRoute('/Invite/AbC_dEf/')).toEqual({
      kind: 'invite',
      token: 'AbC_dEf',
    });
    expect(matchAuthRoute('/invite/')).toBeNull();
    expect(matchAuthRoute('/invite/a/b')).toBeNull();

    expect(matchAuthRoute('/RESET-PASSWORD/XyZ_987/')).toEqual({
      kind: 'reset-password',
      token: 'XyZ_987',
    });
    expect(matchAuthRoute('/reset-password/')).toBeNull();
    expect(matchAuthRoute('/reset-password/a/b')).toBeNull();
    expect(matchAuthRoute('/')).toBeNull();
    expect(matchAuthRoute('/chat')).toBeNull();
  });

  it('builds /login?next=... with encoded pathname and search', () => {
    expect(loginPathFor({ pathname: '/', search: '' })).toBe('/login?next=%2F');
    expect(loginPathFor({ pathname: '/chat', search: '?a=1&b=2' })).toBe(
      '/login?next=%2Fchat%3Fa%3D1%26b%3D2'
    );
  });

  it('validates next against open redirects and auth routes', () => {
    expect(safeNextPath('')).toBe('/');
    expect(safeNextPath('?next=')).toBe('/');
    expect(safeNextPath('?next=%2Ftasks%3Ftab%3D1%23top')).toBe('/tasks?tab=1#top');
    expect(safeNextPath('?next=%2Freset-password%2Fabc')).toBe('/');
    expect(safeNextPath('?next=%2FLOGIN%2F')).toBe('/');
    expect(safeNextPath('?next=%2Flogin%23section')).toBe('/');
    expect(safeNextPath('?next=https%3A%2F%2Fevil.example')).toBe('/');
    expect(safeNextPath('?next=%2F%2Fevil.example')).toBe('/');
    expect(safeNextPath('?next=%2F%5Cevil.example')).toBe('/');
    // URL parsing drops tab, LF and CR, so these become //evil.example in the browser.
    expect(safeNextPath('?next=%2F%09%2Fevil.example')).toBe('/');
    expect(safeNextPath('?next=%2F%0A%2Fevil.example')).toBe('/');
    expect(safeNextPath('?next=%2F%0D%5Cevil.example')).toBe('/');
    expect(safeNextPath('?next=%2Flo%09gin')).toBe('/');
  });
});

describe('queryClient store reset', () => {
  it('clears non-auth queries on resetAllStores while keeping [auth, me]', () => {
    moduleQueryClient.setQueryData(ME_QUERY_KEY, ME);
    moduleQueryClient.setQueryData(['tasks', 'list'], ['t1']);
    try {
      resetAllStores();
      expect(moduleQueryClient.getQueryData(ME_QUERY_KEY)).toEqual(ME);
      expect(moduleQueryClient.getQueryData(['tasks', 'list'])).toBeUndefined();
    } finally {
      moduleQueryClient.clear();
    }
  });
});

describe('onUnauthorized handler', () => {
  it('clears stores, removes [auth, me], and navigates to loginPathFor(location) on a 401 from a feature route', async () => {
    const client = new QueryClient();
    client.setQueryData(ME_QUERY_KEY, ME);
    let resets = 0;
    const off = registerStoreReset(() => resets++);
    const nav: string[] = [];

    const onUnauthorized = createUnauthorizedHandler({
      queryClient: client,
      navigate: (to) => nav.push(to),
      getLocation: () => ({ pathname: '/chat', search: '?c=1' }),
    });

    const runtime = createAppRuntime(API_ONLY, null, {
      fetch: async () => envelope(401, 'unauthenticated'),
      onUnauthorized,
      migrated: ['chat'],
    });
    runtime.setCapabilities(['chat']);

    await expect(
      runtime.router.forFeature('chat').request({ method: 'GET', path: '/v1/chat/channels' })
    ).rejects.toThrow();

    off();
    expect(resets).toBe(1);
    expect(client.getQueryData(ME_QUERY_KEY)).toBeUndefined();
    expect(nav).toEqual(['/login?next=%2Fchat%3Fc%3D1']);
  });
});
