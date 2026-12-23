import { createBrowserSession } from '../../../browserSession';
import type { components } from '../../../../api/schema.gen';
import { randomUuid } from '../../../../lib/randomUuid';
import { generateToken, errorResponse, rejectBody, resolveRequestId } from '../../../http';
import { resolveCaller, type RequestContext } from '../../../handlers/auth';
import { DemoStore } from '../../../store';
import { CATALOG_ROUTES } from '../index';
import { newId } from '../model';
import { WorkState, type WorkRoutes } from '../../state';

type Schema = components['schemas'];
type Handler = (ctx: RequestContext) => Response | Promise<Response>;

interface RouteSpec {
  pattern: string;
  segments: string[];
  caller: boolean;
  methods: Record<string, { handler: Handler; json: boolean }>;
}

function compile(routes: WorkRoutes): RouteSpec[] {
  return routes.map(([pattern, caller, methods]) => {
    const resolved: RouteSpec['methods'] = {};
    for (const [method, spec] of Object.entries(methods)) {
      resolved[method] = Array.isArray(spec)
        ? { handler: spec[0], json: true }
        : { handler: spec, json: false };
    }
    return { pattern, segments: pattern.split('/'), caller, methods: resolved };
  });
}

const SPECS = compile(CATALOG_ROUTES);

function splitUrl(path: string): { pathname: string; rawQuery: string | undefined } {
  const index = path.indexOf('?');
  if (index === -1) return { pathname: path, rawQuery: undefined };
  return { pathname: path.slice(0, index), rawQuery: path.slice(index + 1) };
}

function match(pathname: string): { spec: RouteSpec; params: Record<string, string> } | null {
  const parts = pathname.split('/');
  for (const spec of SPECS) {
    if (spec.segments.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < spec.segments.length; i += 1) {
      const expected = spec.segments[i]!;
      const actual = parts[i]!;
      if (expected.startsWith(':')) {
        if (actual === '') {
          ok = false;
          break;
        }
        params[expected.slice(1)] = actual;
      } else if (expected !== actual) {
        ok = false;
        break;
      }
    }
    if (ok) return { spec, params };
  }
  return null;
}

export interface CallOptions {
  body?: unknown;
  key?: string | null;
  headers?: Record<string, string>;
}

export interface Person {
  userId: string;
  orgId: string;
  cookie: string;
}

export interface Harness {
  store: DemoStore;
  person(role: string, orgId?: string): Promise<Person>;
  call(method: string, path: string, person: Person | null, options?: CallOptions): Promise<Response>;
  json<T = Record<string, unknown>>(res: Response, status: number): Promise<T>;
  state(orgId: string): WorkState;
  product(orgId: string, ownerId: string, patch?: Partial<Schema['WorkProduct']>): Schema['WorkProduct'];
  project(orgId: string, leadId: string, patch?: Partial<Schema['WorkProject']>): Schema['WorkProject'];
}

export function createHarness(): Harness {
  const store = new DemoStore();
  const stateFor = (orgId: string): WorkState => {
    let state = store.work.get(orgId);
    if (!state) {
      state = new WorkState();
      store.work.set(orgId, state);
    }
    return state;
  };
  const harness: Harness = {
    store,
    async person(role, orgId) {
      const fixtures = store.contractFixtures();
      const user = await fixtures.createUser({ orgId, role });
      const token = generateToken();
      store.createSession(token, user.userId, user.orgId);
      return { userId: user.userId, orgId: user.orgId, cookie: `achilles_session=${token}` };
    },
    async call(method, path, person, options = {}) {
      const { pathname, rawQuery } = splitUrl(path);
      const matched = match(pathname);
      const headers: Record<string, string> = { ...options.headers };
      if (person) headers.cookie = person.cookie;
      if (options.key !== null && method === 'POST') {
        headers['Idempotency-Key'] = options.key ?? randomUuid();
      }
      let body: string | undefined;
      if (options.body !== undefined) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(options.body);
      } else if (method !== 'GET' && method !== 'DELETE') {
        headers['content-type'] = 'application/json';
        body = '{}';
      }
      const init: RequestInit = { method, headers, body };
      const requestId = resolveRequestId(headers);
      if (!matched) return errorResponse('not_found', requestId);
      const target = matched.spec.methods[method];
      if (!target) {
        return errorResponse('method_not_allowed', requestId, {
          allow: Object.keys(matched.spec.methods),
        });
      }
      const browserSession = createBrowserSession(false, null);
      const env = { store, browserSession, capabilities: [] };
      if (matched.spec.caller) {
        const auth = resolveCaller(env, headers, requestId);
        if (!auth.ok) return auth.response;
      }
      if (target.json) {
        const rejected = rejectBody(init, requestId);
        if (rejected) return rejected;
      }
      return target.handler({
        store,
        browserSession,
        capabilities: [],
        pathname,
        rawQuery,
        method,
        init,
        requestId,
        params: matched.params,
      });
    },
    async json<T>(res: Response, status: number): Promise<T> {
      const text = await res.text();
      if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${text}`);
      return JSON.parse(text) as T;
    },
    state: stateFor,
    product(orgId, ownerId, patch = {}) {
      const state = stateFor(orgId);
      const row: Schema['WorkProduct'] = {
        id: newId(),
        name: 'Achilles',
        ownerId,
        visibility: 'company',
        memberIds: [],
        vision: '',
        audience: '',
        isArchived: false,
        version: 1,
        ...patch,
      };
      state.products.set(row.id, row);
      return row;
    },
    project(orgId, leadId, patch = {}) {
      const state = stateFor(orgId);
      const row: Schema['WorkProject'] = {
        id: newId(),
        key: 'Q4L',
        name: 'Q4 Launch',
        description: '',
        color: '#2563eb',
        visibility: 'private',
        leadId,
        ownerTeamId: null,
        memberIds: [],
        state: 'active',
        targetOn: null,
        baselineTargetOn: null,
        version: 1,
        ...patch,
      };
      state.projects.set(row.id, row);
      return row;
    },
  };
  return harness;
}

export function seedItem(
  store: DemoStore,
  orgId: string,
  actorId: string,
  patch: Partial<ReturnType<WorkState['createItem']>> & { title?: string } = {},
): ReturnType<WorkState['createItem']> {
  const state = store.work.get(orgId) ?? (() => {
    const created = new WorkState();
    store.work.set(orgId, created);
    return created;
  })();
  const { title = 'Work item', ...rest } = patch;
  const item = state.createItem(
    title,
    rest.assigneeId ?? actorId,
    rest.reporterId ?? actorId,
    rest.projectId ?? null,
    rest.teamId ?? null,
  );
  Object.assign(item, rest);
  return item;
}
