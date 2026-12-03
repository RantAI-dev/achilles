import { describe, expect, it } from 'bun:test';
import { createDemoRuntime } from '../index';
import { createDemoFetch } from '../transport';
import { createDemoWs } from '../ws';

describe('demo runtime and edge cases', () => {
  it('createDemoRuntime builds seedDataSource, fetch, initialMe and ws', async () => {
    const runtime = createDemoRuntime();
    expect(runtime.seedDataSource.mode).toBe('demo');
    expect(runtime.initialMe.capabilities).toEqual([]);
    expect(runtime.ws.state()).toBe('idle');
    runtime.ws.connect();
    expect(runtime.ws.state()).toBe('open');
    const res = await runtime.fetch('/v1/auth/me');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(runtime.initialMe);
  });

  it('createDemoWs manages state and subscriptions', () => {
    const ws = createDemoWs();
    expect(ws.state()).toBe('idle');
    const unsubFrame = ws.onFrame(() => {});
    const unsubResync = ws.onResync(() => {});
    ws.connect();
    expect(ws.state()).toBe('open');
    ws.send({ type: 'ping' });
    unsubFrame();
    unsubResync();
    ws.disconnect();
    expect(ws.state()).toBe('closed');
  });

  it('validates login field types, arrays, unknown keys with slashes, and wrong methods on logout', async () => {
    const fetch = createDemoFetch();

    const wrongTypes = await fetch('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 123, password: false, 'a/b~c': true }),
    });
    expect(wrongTypes.status).toBe(400);
    const body = (await wrongTypes.json()) as { error: { errors: { field: string }[] } };
    expect(body.error.errors.map((e) => e.field)).toEqual(['/email', '/password', '/a~1b~0c']);

    const arrRes = await fetch('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '[]',
    });
    expect(arrRes.status).toBe(400);

    const badLogoutMethod = await fetch('/v1/auth/logout', { method: 'DELETE' });
    expect(badLogoutMethod.status).toBe(405);
    expect(badLogoutMethod.headers.get('allow')).toBe('POST');
  });
});
