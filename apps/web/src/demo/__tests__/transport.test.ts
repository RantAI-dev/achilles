import { describe, expect, it } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { contractFetch, createDemoFetch } from '../transport';

const OWNER = usersFixture[0];
const ADMIN = usersFixture.find((u) => u.orgRole === 'admin')!;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function post(fetch: ReturnType<typeof createDemoFetch>, path: string, body: unknown) {
  return fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function expectError(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  const requestId = res.headers.get('x-request-id');
  expect(requestId).toMatch(UUID);
  const body = (await res.json()) as { error: { code: string; message: string; requestId: string; errors?: { field: string }[] } };
  expect(body.error.code).toBe(code);
  expect(typeof body.error.message).toBe('string');
  expect(body.error.requestId).toBe(requestId!);
  if (status === 401) expect(res.headers.get('www-authenticate')).toBe('Bearer');
  return body.error;
}

describe('demo transport', () => {
  it('exports contractFetch for the contract harness', () => {
    expect(typeof contractFetch).toBe('function');
  });

  it('starts signed in as the default persona with an empty capability list', async () => {
    const fetch = createDemoFetch();
    const res = await fetch('/v1/auth/me');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-request-id')).toMatch(UUID);
    expect(await res.json()).toEqual({
      user: { id: OWNER.id, email: OWNER.email, displayName: OWNER.name },
      organization: { id: orgFixture.id, name: orgFixture.name, role: 'owner' },
      capabilities: [],
      maxUploadBytes: 26_214_400,
      maxMultipartUploadBytes: 1_073_741_824,
      isStorageConfigured: true,
    });
  });

  it('signs out on logout, answers 401 on /me, and signs a fixture user in again', async () => {
    const fetch = createDemoFetch();
    const out = await fetch('/v1/auth/logout', { method: 'POST' });
    expect(out.status).toBe(204);
    expect(out.headers.get('x-request-id')).toMatch(UUID);
    await expectError(await fetch('/v1/auth/me'), 401, 'unauthenticated');

    const login = await post(fetch, '/v1/auth/login', { email: `  ${ADMIN.email.toUpperCase()} `, password: 'anything' });
    expect(login.status).toBe(200);
    const me = (await login.json()) as { user: { id: string }; organization: { role: string } };
    expect(me.user.id).toBe(ADMIN.id);
    expect(me.organization.role).toBe('admin');
    const again = await fetch('/v1/auth/me');
    expect(((await again.json()) as { user: { id: string } }).user.id).toBe(ADMIN.id);
  });

  it('refuses an unknown email or an empty password with 401', async () => {
    const fetch = createDemoFetch();
    await expectError(await post(fetch, '/v1/auth/login', { email: 'nobody@example.com', password: 'x' }), 401, 'unauthenticated');
    await expectError(await post(fetch, '/v1/auth/login', { email: OWNER.email, password: '' }), 401, 'unauthenticated');
  });

  it('rejects a bad login body with 400 and one field error per bad field', async () => {
    const fetch = createDemoFetch();
    const missing = await expectError(await post(fetch, '/v1/auth/login', {}), 400, 'invalid_request');
    expect(missing.errors?.map((e) => e.field).sort()).toEqual(['/email', '/password']);
    const unknown = await expectError(
      await post(fetch, '/v1/auth/login', { email: OWNER.email, password: 'x', remember: true }),
      400,
      'invalid_request'
    );
    expect(unknown.errors?.map((e) => e.field)).toEqual(['/remember']);
    await expectError(await post(fetch, '/v1/auth/login', '{not json'), 400, 'invalid_request');
  });

  it('answers invite and reset confirmations with 400 on /token', async () => {
    const fetch = createDemoFetch();
    for (const path of ['/v1/auth/invites/accept', '/v1/auth/password-resets/confirm']) {
      const err = await expectError(await post(fetch, path, { token: 'A'.repeat(43), password: 'a long password' }), 400, 'invalid_request');
      expect(err.errors?.map((e) => e.field)).toEqual(['/token']);
    }
  });

  it('answers 404 for an unknown path and 405 for a wrong method', async () => {
    const fetch = createDemoFetch();
    await expectError(await fetch('/v1/nope'), 404, 'not_found');
    const wrongPost = await post(fetch, '/v1/auth/me', {});
    expect(wrongPost.headers.get('allow')).toContain('GET');
    await expectError(wrongPost, 405, 'method_not_allowed');
    const wrongGet = await fetch('/v1/auth/login');
    expect(wrongGet.headers.get('allow')).toContain('POST');
    await expectError(wrongGet, 405, 'method_not_allowed');
  });

  it('echoes a valid caller X-Request-Id and replaces an invalid one', async () => {
    const fetch = createDemoFetch();
    const ok = await fetch('/v1/auth/me', { headers: { 'X-Request-Id': 'trace.abc_123-x' } });
    expect(ok.headers.get('x-request-id')).toBe('trace.abc_123-x');
    const bad = await fetch('/v1/nope', { headers: { 'X-Request-Id': 'has space' } });
    const err = await expectError(bad, 404, 'not_found');
    expect(err.requestId).not.toBe('has space');
    const long = await fetch('/v1/auth/me', { headers: { 'X-Request-Id': 'a'.repeat(129) } });
    expect(long.headers.get('x-request-id')).toMatch(UUID);
  });

  it('keeps one session per instance, and reset() signs the default persona back in', async () => {
    const a = createDemoFetch();
    const b = createDemoFetch();
    await a('/v1/auth/logout', { method: 'POST' });
    expect((await a('/v1/auth/me')).status).toBe(401);
    expect((await b('/v1/auth/me')).status).toBe(200);
    a.reset();
    expect((await a('/v1/auth/me')).status).toBe(200);
  });
});
