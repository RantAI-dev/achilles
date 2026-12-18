import { createBrowserSession } from '../../../browserSession';
import type { RequestContext } from '../../../handlers/auth';
import { rejectBody, resolveRequestId } from '../../../http';
import { DemoStore, type OrgRole, type TeamRecord } from '../../../store';
import { randomUuid } from '../../../../lib/randomUuid';
import { WorkState } from '../../state';
import { CONTEXT_ROUTES } from '../index';

export interface TestCaller {
  userId: string;
  orgId: string;
}

export interface TestRequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
}

export function createStore(): DemoStore {
  const store = new DemoStore();
  return store;
}

export function createOrg(store: DemoStore, name = 'Test Org'): string {
  const id = randomUuid();
  store.orgs.set(id, { id, name });
  return id;
}

export function addUser(
  store: DemoStore,
  orgId: string,
  role: OrgRole,
  displayName = 'Test User'
): TestCaller {
  const id = randomUuid();
  const now = store.nowIso();
  const email = `${id.slice(0, 8)}@example.test`;
  store.users.set(id, {
    id,
    email,
    emailNormalized: email,
    displayName,
    status: 'active',
    password: null,
    acceptAnyNonEmptyPassword: true,
  });
  store.memberships.push({
    id: randomUuid(),
    orgId,
    userId: id,
    role,
    managerId: null,
    deactivatedAt: null,
    createdAt: now,
    updatedAt: now,
    createdSeq: store.nextSeq(),
  });
  return { userId: id, orgId };
}

export function addTeam(
  store: DemoStore,
  orgId: string,
  leadId: string,
  memberIds: string[] = [],
  opts: { name?: string; handle?: string } = {}
): TeamRecord {
  const id = randomUuid();
  const now = store.nowIso();
  const handle = opts.handle ?? `team-${id.slice(0, 8)}`;
  const team: TeamRecord = {
    id,
    orgId,
    handle,
    name: opts.name ?? `Team ${id.slice(0, 6)}`,
    description: '',
    leadId,
    autoSpace: false,
    defaultSpaceId: null,
    createdAt: now,
    updatedAt: now,
  };
  store.teams.set(id, team);
  const seen = new Set<string>([leadId]);
  const roster = [leadId, ...memberIds.filter((id2) => (seen.has(id2) ? false : (seen.add(id2), true)))];
  for (const userId of roster) {
    store.teamMembers.push({
      id: randomUuid(),
      orgId,
      teamId: id,
      userId,
      addedAt: now,
    });
  }
  return team;
}

export function deactivate(store: DemoStore, orgId: string, userId: string): void {
  const membership = store.findMembership(orgId, userId);
  if (membership) membership.deactivatedAt = store.nowIso();
}

export function workState(store: DemoStore, orgId: string): WorkState {
  let state = store.work.get(orgId);
  if (!state) {
    state = new WorkState();
    store.work.set(orgId, state);
  }
  return state;
}

export async function call(
  store: DemoStore,
  caller: TestCaller,
  method: string,
  path: string,
  opts: TestRequestOptions = {}
): Promise<Response> {
  const qIndex = path.indexOf('?');
  const pathname = qIndex === -1 ? path : path.slice(0, qIndex);
  const rawQuery = qIndex === -1 ? undefined : path.slice(qIndex + 1);
  const headerEntries: Record<string, string> = { ...(opts.headers ?? {}) };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headerEntries['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const init: RequestInit = {
    method,
    headers: headerEntries,
    body,
  };
  const requestId = resolveRequestId(init.headers);
  const parts = pathname.split('/');
  let matched: { handler: (ctx: RequestContext) => Response | Promise<Response>; json: boolean; params: Record<string, string> } | null = null;
  for (const [pattern, _caller, methods] of CONTEXT_ROUTES) {
    const patternParts = pattern.split('/');
    if (patternParts.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < patternParts.length; i += 1) {
      const expected = patternParts[i];
      const actual = parts[i];
      if (expected.startsWith(':')) {
        if (!actual) {
          ok = false;
          break;
        }
        params[expected.slice(1)] = actual;
      } else if (expected !== actual) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const spec = methods[method];
    if (!spec) break;
    matched = Array.isArray(spec)
      ? { handler: spec[0], json: true, params }
      : { handler: spec, json: false, params };
    break;
  }
  if (!matched) {
    return new Response(JSON.stringify({ error: { code: 'not_found', message: 'Not found.', requestId } }), {
      status: 404,
      headers: { 'content-type': 'application/json', 'X-Request-Id': requestId },
    });
  }
  if (matched.json) {
    const rejected = rejectBody(init, requestId);
    if (rejected) return rejected;
  }
  return matched.handler({
    store,
    browserSession: createBrowserSession(true, { userId: caller.userId, orgId: caller.orgId }),
    capabilities: [],
    pathname,
    rawQuery,
    method,
    init,
    requestId,
    params: matched.params,
  });
}

export async function json<T>(res: Response, status = 200): Promise<T> {
  const text = await res.text();
  if (res.status !== status) {
    throw new Error(`expected ${status}, got ${res.status}: ${text}`);
  }
  return JSON.parse(text) as T;
}

export async function errorCode(res: Response, status: number, code: string): Promise<void> {
  const body = await json<{ error: { code: string } }>(res, status);
  if (body.error.code !== code) {
    throw new Error(`expected ${code}, got ${body.error.code}`);
  }
}

export function newProjectBody(leadId: string, overrides: Record<string, unknown> = {}) {
  return {
    name: 'Q4 Launch',
    key: `P${Math.floor(Math.random() * 900000 + 100000)}`,
    visibility: 'company',
    leadId,
    ownerTeamId: null,
    description: '',
    color: '#2563eb',
    memberIds: [],
    targetOn: null,
    ...overrides,
  };
}

export function newProductBody(ownerId: string, overrides: Record<string, unknown> = {}) {
  return {
    name: `Product ${Math.floor(Math.random() * 900000 + 100000)}`,
    visibility: 'company',
    ownerId,
    memberIds: [],
    vision: '',
    audience: '',
    ...overrides,
  };
}

export function newItemRow(
  store: DemoStore,
  orgId: string,
  opts: {
    projectId?: string | null;
    teamId?: string | null;
    assigneeId: string;
    category?: string;
    typeKey?: string;
    id?: string;
  }
) {
  const state = workState(store, orgId);
  const row = state.createItem('Work item', opts.assigneeId, opts.assigneeId, opts.projectId ?? null, opts.teamId ?? null, {
    ...(opts.category ? { category: opts.category } : {}),
    ...(opts.typeKey ? { typeKey: opts.typeKey } : {}),
  });
  if (opts.id) {
    state.items.delete(row.id);
    const fixed = { ...row, id: opts.id };
    state.items.set(opts.id, fixed);
    return fixed;
  }
  return row;
}
