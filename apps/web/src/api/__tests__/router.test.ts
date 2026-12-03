import { describe, expect, it } from 'bun:test';
import type { FeatureKey, FeatureRoute } from '../access';
import { ApiError } from '../errors';
import type { Transport } from '../http';
import { createTransportRouter } from '../router';

function recorder(name: string) {
  const calls: string[] = [];
  const transport: Transport = {
    request: async <T,>(req: { path: string }) => {
      calls.push(req.path);
      return name as T;
    },
  };
  return { calls, transport };
}

async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError);
    return err as ApiError;
  }
  throw new Error('expected the call to fail');
}

describe('createTransportRouter', () => {
  it('sends each feature where route() says, asking again on every request', async () => {
    const api = recorder('api');
    const demo = recorder('demo');
    const auth = recorder('auth');
    let chatRoute: FeatureRoute = 'demo';
    const router = createTransportRouter({
      auth: auth.transport,
      api: api.transport,
      demo: demo.transport,
      route: (key: FeatureKey) => (key === 'chat' ? chatRoute : 'hidden'),
    });
    const chat = router.forFeature('chat');
    expect(await chat.request({ method: 'GET', path: '/v1/a' })).toBe('demo');
    chatRoute = 'api';
    expect(await chat.request({ method: 'GET', path: '/v1/b' })).toBe('api');
    expect(demo.calls).toEqual(['/v1/a']);
    expect(api.calls).toEqual(['/v1/b']);
  });

  it('rejects a hidden feature with 404 not_found without calling any transport', async () => {
    const api = recorder('api');
    const demo = recorder('demo');
    const router = createTransportRouter({
      auth: api.transport,
      api: api.transport,
      demo: demo.transport,
      route: () => 'hidden',
    });
    const err = await rejection(router.forFeature('tasks').request({ method: 'GET', path: '/v1/tasks' }));
    expect(err.status).toBe(404);
    expect(err.code).toBe('not_found');
    expect(api.calls).toEqual([]);
    expect(demo.calls).toEqual([]);
  });

  it('rejects a demo route with 404 not_found when there is no demo transport', async () => {
    const api = recorder('api');
    const router = createTransportRouter({ auth: api.transport, api: api.transport, demo: null, route: () => 'demo' });
    const err = await rejection(router.forFeature('chat').request({ method: 'GET', path: '/v1/x' }));
    expect(err.code).toBe('not_found');
    expect(api.calls).toEqual([]);
  });

  it('exposes the auth transport it was given, whatever the routes say', async () => {
    const api = recorder('api');
    const auth = recorder('auth');
    const router = createTransportRouter({ auth: auth.transport, api: api.transport, demo: null, route: () => 'hidden' });
    expect(await router.auth.request({ method: 'GET', path: '/v1/auth/me' })).toBe('auth');
  });
});
