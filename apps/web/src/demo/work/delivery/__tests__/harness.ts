import { createBrowserSession } from '../../../browserSession';
import orgFixture from '../../../fixtures/org.json';
import usersFixture from '../../../fixtures/users.json';
import type { ErrorCode } from '../../../../api/error-codes.gen';
import { resolveCaller, type RequestContext } from '../../../handlers/auth';
import { errorResponse, rejectBody, resolveRequestId } from '../../../http';
import { DemoStore, type OrgRole } from '../../../store';
import { WorkState } from '../../state';
import { DELIVERY_ROUTES } from '../index';

type Handler = (ctx: RequestContext) => Response | Promise<Response>;

export interface Actor {
  userId: string;
  cookie: string;
}

function matchRoute(
  method: string,
  pathname: string
): { params: Record<string, string>; handler: Handler; json: boolean } | null | 'method' {
  const parts = pathname.split('/');
  for (const [pattern, _caller, methods] of DELIVERY_ROUTES) {
    const segments = pattern.split('/');
    if (segments.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < segments.length; i += 1) {
      const expected = segments[i];
      const actual = parts[i];
      if (expected.startsWith(':')) {
        if (actual === '') {
          matched = false;
          break;
        }
        params[expected.slice(1)] = actual;
      } else if (expected !== actual) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    const methodSpec = methods[method];
    if (!methodSpec) return 'method';
    if (Array.isArray(methodSpec)) {
      return { params, handler: methodSpec[0], json: true };
    }
    return { params, handler: methodSpec, json: false };
  }
  return null;
}

function splitPath(path: string): { pathname: string; rawQuery: string | undefined } {
  const url = new URL(path, 'http://demo.local');
  return {
    pathname: url.pathname,
    rawQuery: url.search ? url.search.slice(1) : undefined,
  };
}

export interface Harness {
  store: DemoStore;
  call(
    actor: Actor,
    method: string,
    path: string,
    body?: unknown,
    opts?: { key?: string | null; headers?: Record<string, string> }
  ): Promise<Response>;
  state: () => WorkState;
}

export function createHarness(): Harness {
  const store = new DemoStore();
  const browserSession = createBrowserSession(false, null);
  const capabilities: string[] = [];
  let seq = 0;
  const state = (): WorkState => {
    let value = store.work.get(orgFixture.id);
    if (!value) {
      value = new WorkState();
      store.work.set(orgFixture.id, value);
    }
    return value;
  };
  return {
    store,
    state,
    async call(actor, method, path, body, opts) {
      const headers = new Headers(opts?.headers);
      headers.set('cookie', actor.cookie);
      if (body !== undefined) headers.set('content-type', 'application/json');
      if (opts?.key !== null && (opts?.key !== undefined || method !== 'GET')) {
        headers.set('idempotency-key', opts?.key ?? `key-${(seq += 1)}`);
      }
      const requestId = resolveRequestId(headers);
      const init: RequestInit = {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      };
      const { pathname, rawQuery } = splitPath(path);
      const matched = matchRoute(method.toUpperCase(), pathname);
      if (matched === null) return errorResponse('not_found', requestId);
      if (matched === 'method') return errorResponse('method_not_allowed', requestId);
      const env = { store, browserSession, capabilities };
      const auth = resolveCaller(env, headers, requestId);
      if (!auth.ok) return auth.response;
      if (matched.json) {
        const rejected = rejectBody(init, requestId);
        if (rejected) return rejected;
      }
      return matched.handler({
        ...env,
        pathname,
        rawQuery,
        method: method.toUpperCase(),
        init,
        requestId,
        params: matched.params,
      });
    },
  };
}

export function actorFor(store: DemoStore, email: string): Actor {
  const user = usersFixture.find((entry) => entry.email === email);
  if (!user) throw new Error(`No fixture user ${email}`);
  const token = `tok-${user.id}`;
  store.createSession(token, user.id, orgFixture.id);
  return { userId: user.id, cookie: `achilles_session=${token}` };
}

export function createOutsider(store: DemoStore): Actor {
  const orgId = '11111111-1111-4111-8111-111111111111';
  const userId = '22222222-2222-4222-8222-222222222222';
  store.orgs.set(orgId, { id: orgId, name: 'Outside Org' });
  store.users.set(userId, {
    id: userId,
    email: 'outsider@outside.test',
    emailNormalized: 'outsider@outside.test',
    displayName: 'Outside Owner',
    status: 'active',
    password: null,
    acceptAnyNonEmptyPassword: true,
  });
  store.memberships.push({
    id: '33333333-3333-4333-8333-333333333333',
    orgId,
    userId,
    role: 'owner' as OrgRole,
    managerId: null,
    deactivatedAt: null,
    createdAt: store.nowIso(),
    updatedAt: store.nowIso(),
    createdSeq: store.nextSeq(),
  });
  const token = `tok-${userId}`;
  store.createSession(token, userId, orgId);
  return { userId, cookie: `achilles_session=${token}` };
}

export interface SeedProjectInput {
  id?: string;
  key?: string;
  name?: string;
  leadId: string;
  visibility?: string;
  memberIds?: string[];
  ownerTeamId?: string | null;
  state?: string;
  version?: number;
  targetOn?: string | null;
  baselineTargetOn?: string | null;
}

export function seedProject(
  harness: Harness,
  input: SeedProjectInput
): { id: string; key: string; version: number } {
  const id = input.id ?? crypto.randomUUID();
  const key = input.key ?? 'PRJ';
  harness.state().projects.set(id, {
    id,
    key,
    name: input.name ?? 'Project',
    description: '',
    color: '#2563eb',
    leadId: input.leadId,
    ownerTeamId: input.ownerTeamId ?? null,
    visibility: input.visibility ?? 'company',
    memberIds: input.memberIds ?? [],
    state: input.state ?? 'active',
    version: input.version ?? 1,
    targetOn: input.targetOn ?? null,
    baselineTargetOn: input.baselineTargetOn ?? null,
  });
  return { id, key, version: input.version ?? 1 };
}

export async function json<T>(res: Response, expectedStatus?: number): Promise<T> {
  if (expectedStatus !== undefined && res.status !== expectedStatus) {
    throw new Error(
      `Expected ${expectedStatus}, got ${res.status}: ${await res.clone().text()}`
    );
  }
  return (await res.json()) as T;
}

export async function errorOf(
  res: Response,
  expectedStatus?: number
): Promise<{ code: ErrorCode | string; errors?: { field: string; code: string }[] }> {
  if (expectedStatus !== undefined && res.status !== expectedStatus) {
    throw new Error(
      `Expected ${expectedStatus}, got ${res.status}: ${await res.clone().text()}`
    );
  }
  return ((await res.json()) as {
    error: { code: ErrorCode | string; errors?: { field: string; code: string }[] };
  }).error;
}

export { orgFixture, usersFixture };
