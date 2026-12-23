import { createBrowserSession } from '../../../browserSession';
import type { components } from '../../../../api/schema.gen';
import type { DemoFetch } from '../../../../api/demoRuntimeTypes';
import { type RequestContext, resolveCaller } from '../../../handlers/auth';
import { rejectBody, resolveRequestId } from '../../../http';
import { DemoStore } from '../../../store';
import { type Schema, WorkState } from '../../state';
import { ITEM_ROUTES } from '..';

type RouteHandler = (ctx: RequestContext) => Response | Promise<Response>;

interface RouteEntry {
  pattern: string;
  segments: string[];
  caller: boolean;
  methods: Record<string, { handler: RouteHandler; json: boolean }>;
}

const routes: RouteEntry[] = ITEM_ROUTES.map(([pattern, caller, methods]) => {
  const resolved: Record<string, { handler: RouteHandler; json: boolean }> = {};
  for (const [method, spec] of Object.entries(methods)) {
    resolved[method] = Array.isArray(spec)
      ? { handler: spec[0], json: true }
      : { handler: spec as RouteHandler, json: false };
  }
  return { pattern, segments: pattern.split('/'), caller, methods: resolved };
});

function matchRoute(pathname: string): RouteEntry | null {
  const parts = pathname.split('/');
  for (const entry of routes) {
    if (entry.segments.length !== parts.length) continue;
    let ok = true;
    for (let i = 0; i < entry.segments.length; i += 1) {
      const expected = entry.segments[i]!;
      const actual = parts[i]!;
      if (expected.startsWith(':')) {
        if (actual === '') {
          ok = false;
          break;
        }
      } else if (expected !== actual) {
        ok = false;
        break;
      }
    }
    if (ok) return entry;
  }
  return null;
}

function paramsOf(entry: RouteEntry, pathname: string): Record<string, string> {
  const parts = pathname.split('/');
  const params: Record<string, string> = {};
  entry.segments.forEach((segment, index) => {
    if (segment.startsWith(':')) params[segment.slice(1)] = parts[index]!;
  });
  return params;
}

export function createItemsFetch(store: DemoStore): DemoFetch {
  const browserSession = createBrowserSession(false, null);
  const env = { store, browserSession, capabilities: [] };
  const demoFetch = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const requestId = resolveRequestId(init.headers);
    const url = new URL(path, 'http://items.test');
    const pathname = url.pathname;
    const rawQuery = url.search ? url.search.slice(1) : undefined;
    const method = (init.method ?? 'GET').toUpperCase();
    const entry = matchRoute(pathname);
    if (!entry) {
      return new Response(JSON.stringify({ error: { code: 'not_found', message: 'Not found.', requestId } }), {
        status: 404,
        headers: { 'Content-Type': 'application/json', 'X-Request-Id': requestId },
      });
    }
    const target = entry.methods[method];
    if (!target) {
      return new Response(JSON.stringify({ error: { code: 'method_not_allowed', message: 'Method not allowed.', requestId } }), {
        status: 405,
        headers: { 'Content-Type': 'application/json', 'X-Request-Id': requestId },
      });
    }
    if (entry.caller) {
      const auth = resolveCaller(env, init.headers, requestId);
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
      params: paramsOf(entry, pathname),
    });
  };
  demoFetch.reset = () => {};
  demoFetch.setActingUser = () => {};
  return demoFetch;
}

export interface TestPerson {
  userId: string;
  orgId: string;
  role: 'owner' | 'admin' | 'member' | 'guest';
  cookie: string;
  api: (method: string, path: string, body?: unknown, options?: { key?: string | null }) => Promise<Response>;
}

export async function setupOrg(store: DemoStore): Promise<{
  orgId: string;
  owner: TestPerson;
  admin: TestPerson;
  member: TestPerson;
  guest: TestPerson;
  fetch: DemoFetch;
  fixtures: ReturnType<DemoStore['contractFixtures']>;
}> {
  const fetch = createItemsFetch(store);
  const fixtures = store.contractFixtures();
  const orgId = await fixtures.createOrg('Items Org');
  async function make(role: 'owner' | 'admin' | 'member' | 'guest'): Promise<TestPerson> {
    const user = await fixtures.createUser({ orgId, role });
    const token = `session-${user.userId}`;
    store.createSession(token, user.userId, orgId);
    const cookie = `achilles_session=${token}`;
    return {
      userId: user.userId,
      orgId,
      role,
      cookie,
      api: (method, path, body, options) => {
        const headers: Record<string, string> = { cookie, 'x-request-id': `req-${Math.random().toString(36).slice(2)}` };
        if (body !== undefined) headers['content-type'] = 'application/json';
        const key = options?.key === undefined ? crypto.randomUUID() : options.key;
        if (key !== null) headers['Idempotency-Key'] = key;
        return fetch(path, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      },
    };
  }
  const owner = await make('owner');
  const admin = await make('admin');
  const member = await make('member');
  const guest = await make('guest');
  return { orgId, owner, admin, member, guest, fetch, fixtures };
}

export function ensureWorkState(store: DemoStore, orgId: string): WorkState {
  let state = store.work.get(orgId);
  if (!state) {
    state = new WorkState();
    store.work.set(orgId, state);
  }
  return state;
}

export function seedProject(
  store: DemoStore,
  orgId: string,
  input: {
    leadId: string;
    key?: string;
    visibility?: 'private' | 'company' | 'team';
    memberIds?: string[];
    ownerTeamId?: string | null;
    state?: string;
  },
): Schema['WorkProject'] {
  const state = ensureWorkState(store, orgId);
  const project: Schema['WorkProject'] = {
    id: crypto.randomUUID(),
    key: input.key ?? `PRJ${state.projects.size + 1}`,
    name: `Project ${state.projects.size + 1}`,
    description: '',
    color: '#2563eb',
    visibility: input.visibility ?? 'private',
    leadId: input.leadId,
    memberIds: input.memberIds ?? [],
    ownerTeamId: input.ownerTeamId ?? null,
    state: input.state ?? 'active',
    version: 1,
    targetOn: null,
    baselineTargetOn: null,
  };
  state.projects.set(project.id, project);
  return project;
}

export function seedProduct(
  store: DemoStore,
  orgId: string,
  ownerId: string,
  input: { visibility?: 'private' | 'company'; memberIds?: string[]; isArchived?: boolean; name?: string } = {},
): Schema['WorkProduct'] {
  const state = ensureWorkState(store, orgId);
  const product: Schema['WorkProduct'] = {
    id: crypto.randomUUID(),
    name: input.name ?? 'Product',
    visibility: input.visibility ?? 'company',
    ownerId,
    memberIds: input.memberIds ?? [],
    vision: '',
    audience: '',
    version: 1,
    isArchived: input.isArchived ?? false,
  };
  state.products.set(product.id, product);
  return product;
}

export function seedFeature(
  store: DemoStore,
  orgId: string,
  productId: string,
  ownerId: string,
  name = 'Feature',
): Schema['FeatureDetail'] {
  const state = ensureWorkState(store, orgId);
  const now = new Date().toISOString();
  const feature: Schema['FeatureDetail'] = {
    id: crypto.randomUUID(),
    productId,
    areaId: crypto.randomUUID(),
    ownerId,
    name,
    description: '',
    stage: 'discovery',
    stageReason: '',
    migrationMessage: '',
    version: 1,
    createdAt: now,
    updatedAt: now,
    subfeatureIds: [],
    dependencyIds: [],
    usedByIds: [],
    linkedWorkItemIds: [],
    documents: [],
    decisions: [],
    parentId: null,
    effectiveOn: null,
  };
  state.features.set(feature.id, feature);
  return feature;
}

export function seedSprint(
  store: DemoStore,
  orgId: string,
  projectId: string,
  itemIds: string[],
): Schema['WorkSprint'] {
  const state = ensureWorkState(store, orgId);
  const now = new Date().toISOString();
  const sprint: Schema['WorkSprint'] = {
    id: crypto.randomUUID(),
    projectId,
    name: 'Sprint 1',
    goal: '',
    status: 'active',
    startsOn: '2026-12-01',
    endsOn: '2026-12-14',
    itemIds: [...itemIds],
    version: 1,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    finishedAt: null,
  };
  state.sprints.set(sprint.id, sprint);
  return sprint;
}

export function seedRelease(
  store: DemoStore,
  orgId: string,
  productId: string,
  ownerId: string,
  itemIds: string[],
  status = 'planned',
): Schema['ReleaseDetail'] {
  const state = ensureWorkState(store, orgId);
  const now = new Date().toISOString();
  const release: Schema['ReleaseDetail'] = {
    id: crypto.randomUUID(),
    productId,
    name: '1.0',
    ownerId,
    notes: '',
    plannedOn: '2026-12-15',
    releasedAt: null,
    status,
    version: 1,
    itemIds: [...itemIds],
    featureIds: [],
    createdAt: now,
    updatedAt: now,
    correctsReleaseId: null,
    snapshot: null,
  };
  state.releases.set(release.id, release);
  return release;
}

export function seedTeam(
  store: DemoStore,
  orgId: string,
  leadId: string,
  memberIds: string[] = [],
): { id: string } {
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  store.teams.set(id, {
    id,
    orgId,
    handle: `team-${id.slice(0, 8)}`,
    name: 'Team',
    description: '',
    leadId,
    autoSpace: false,
    defaultSpaceId: null,
    createdAt: now,
    updatedAt: now,
  });
  for (const userId of [leadId, ...memberIds]) {
    if (store.teamMembers.some((m) => m.teamId === id && m.userId === userId)) continue;
    store.teamMembers.push({
      id: crypto.randomUUID(),
      orgId,
      teamId: id,
      userId,
      addedAt: now,
    });
  }
  return { id };
}

export type Schemas = components['schemas'];

export function itemBody(assigneeId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'Review onboarding copy',
    typeKey: 'task',
    projectId: null,
    teamId: null,
    parentId: null,
    assigneeId,
    priority: 'medium',
    startOn: null,
    dueOn: null,
    productIds: [],
    featureIds: [],
    fieldValues: {},
    ...extra,
  };
}

export async function bodyJson<T = Record<string, unknown>>(res: Response, status: number): Promise<T> {
  const text = await res.text();
  if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${text}`);
  return JSON.parse(text) as T;
}

export async function errorCode(res: Response, status: number, code: string): Promise<void> {
  const text = await res.text();
  if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${text}`);
  const parsed = JSON.parse(text) as { error: { code: string } };
  if (parsed.error.code !== code) throw new Error(`expected ${code}, got ${parsed.error.code}`);
}
