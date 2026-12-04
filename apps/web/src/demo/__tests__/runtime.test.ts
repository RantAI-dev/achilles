import { describe, expect, it } from 'bun:test';
import { createDemoRuntime } from '../index';
import { createDemoFetch } from '../transport';
import { createDemoWs } from '../ws';

async function waitForState(ws: ReturnType<typeof createDemoWs>, expected: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (ws.state() !== expected && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(ws.state()).toBe(expected);
}

describe('demo runtime and edge cases', () => {
  it('createDemoRuntime builds seedDataSource, fetch, initialMe and ws', async () => {
    const runtime = createDemoRuntime();
    expect(runtime.seedDataSource.mode).toBe('demo');
    expect(runtime.initialMe.capabilities).toEqual([]);
    expect(runtime.ws.state()).toBe('idle');
    const frames: unknown[] = [];
    const off = runtime.ws.onFrame((f) => frames.push(f));
    runtime.ws.connect();
    expect(runtime.ws.state()).toBe('connecting');
    await waitForState(runtime.ws, 'open');
    await new Promise((r) => setTimeout(r, 10));
    expect(frames.some((f) => (f as { type?: string }).type === 'ready')).toBe(true);
    off();
    runtime.ws.disconnect();
    expect(runtime.ws.state()).toBe('closed');
    const res = await runtime.fetch('/v1/auth/me');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(runtime.initialMe);
  });

  it('createDemoWs manages state and subscriptions', async () => {
    const ws = createDemoWs();
    expect(ws.state()).toBe('idle');
    const frames: unknown[] = [];
    const unsubFrame = ws.onFrame((f) => frames.push(f));
    const unsubResync = ws.onResync(() => {});
    ws.connect();
    expect(ws.state()).toBe('connecting');
    await waitForState(ws, 'open');
    ws.send({ type: 'ping' });
    await new Promise((r) => setTimeout(r, 10));
    expect(frames.some((f) => (f as { type?: string }).type === 'pong')).toBe(true);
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
