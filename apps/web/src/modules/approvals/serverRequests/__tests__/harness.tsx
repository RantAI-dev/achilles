import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { AppRuntime } from '../../../../api/runtime';
import { createAppRuntime } from '../../../../api/runtime';
import { AccessProvider } from '../../../../api/AccessProvider';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import { API_ONLY, ME, envelope, tick } from '../../../../auth/__tests__/fakeServer';
import { SessionProvider } from '../../../../auth/SessionProvider';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { AchillesProvider } from '../../../../store/AchillesContext';
import type { ServerNavigation } from '../../../tasks/serverWork/contract';
import { ServerRequests } from '../index';
import type { WorkRequest } from '../../../../api/clients/work/delivery';
import type { WorkProduct, WorkProject, WorkTeamSummary } from '../../../../api/clients/work/contexts';
import type { DirectoryEntryResponse } from '../../../../api/clients/contacts';

export { ME, tick };
export const ADA_ID = ME.user.id;
export const GRACE_ID = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4201';
export const OFFICER_ID = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4202';
export const TEAM_ENG = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4301';
export const TEAM_MKT = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4302';
export const PROJECT_Q4 = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4401';
export const PRODUCT_ACH = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4501';

export const directoryEntries: DirectoryEntryResponse[] = [
  { id: ADA_ID, displayName: 'Ada Lovelace', email: 'ada@lovelace.dev', role: 'owner', teamIds: [TEAM_ENG], jobTitle: 'Owner' },
  { id: GRACE_ID, displayName: 'Grace Hopper', email: 'grace@lovelace.dev', role: 'member', teamIds: [TEAM_MKT], jobTitle: 'Manager' },
  { id: OFFICER_ID, displayName: 'Office Bot', email: 'office@lovelace.dev', role: 'member', teamIds: [], jobTitle: 'Operations' },
];

export const teamsFixture: WorkTeamSummary[] = [
  {
    id: TEAM_ENG, name: 'Engineering', handle: 'engineering', description: '', leadId: ADA_ID,
    memberCount: 2, isMember: true, isPinned: false, openCount: 0, contextCount: 1,
    canManageMembers: true, canManageWorkflow: true,
    settings: { template: 'custom', defaultView: 'board', defaultTypeId: '', teamId: TEAM_ENG, stages: { todo: 'To do', inProgress: 'In progress', inReview: 'In review', done: 'Done' }, version: 1 },
  },
  {
    id: TEAM_MKT, name: 'Marketing', handle: 'marketing', description: '', leadId: GRACE_ID,
    memberCount: 1, isMember: false, isPinned: false, openCount: 0, contextCount: 0,
    canManageMembers: false, canManageWorkflow: false,
    settings: { template: 'custom', defaultView: 'board', defaultTypeId: '', teamId: TEAM_MKT, stages: { todo: 'To do', inProgress: 'In progress', inReview: 'In review', done: 'Done' }, version: 1 },
  },
];

export const projectsFixture: WorkProject[] = [
  {
    id: PROJECT_Q4, key: 'Q4L', name: 'Q4 Launch', description: '', color: '#246bcd', leadId: ADA_ID,
    memberIds: [ADA_ID], ownerTeamId: TEAM_ENG, state: 'active', visibility: 'internal', version: 1,
  },
];

export const productsFixture: WorkProduct[] = [
  { id: PRODUCT_ACH, name: 'Achilles', ownerId: ADA_ID, visibility: 'internal', audience: 'internal', vision: '', isArchived: false, memberIds: [ADA_ID], version: 1 },
];

export function requestFixture(overrides: Partial<WorkRequest> = {}): WorkRequest {
  return {
    id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4601',
    requestNumber: 'REQ-100',
    serviceId: 'work_request',
    formVersion: 1,
    title: 'Review launch checklist',
    description: 'Check the release checklist before launch.',
    reporterId: GRACE_ID,
    projectId: null,
    destinationTeamId: TEAM_ENG,
    priority: 'medium',
    answers: {},
    sourceKind: null,
    sourceId: null,
    decisionStatus: 'pending',
    decisionReason: null,
    reviewerId: null,
    fulfillmentMode: 'work_item',
    fulfillmentStatus: 'not_started',
    fulfillmentStepId: null,
    resultItemId: null,
    resultItemKey: null,
    hasResultAccess: false,
    revision: 1,
    version: 1,
    steps: [],
    createdAt: '2026-12-10T08:30:00.000Z',
    updatedAt: '2026-12-10T08:30:00.000Z',
    ...overrides,
  };
}

export function page<T>(data: T[]) {
  return Response.json({ data, nextCursor: null });
}

export function baseRoutes() {
  return {
    'GET /v1/projects': () => page(projectsFixture),
    'GET /v1/work-teams': () => page(teamsFixture),
    'GET /v1/products': () => page(productsFixture),
    'GET /v1/contacts/directory?limit=200': () => page(directoryEntries),
  };
}

export interface MountOptions {
  me?: typeof ME;
  capabilities?: string[];
  migrated?: string[];
  teamId?: string;
  open?: ServerNavigation['open'];
}

export function requestsTree(
  runtime: AppRuntime,
  opts: MountOptions = {},
) {
  const me = opts.me ?? ME;
  const caps = opts.capabilities ?? ['approvals', 'tasks', 'contacts'];
  const migrated = opts.migrated ?? ['approvals', 'tasks', 'contacts'];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const source = runtime.createDataSource(me);
  const open = opts.open ?? (() => {});
  const tree = (teamId = opts.teamId) => (
    <QueryClientProvider client={client}>
      <RuntimeProvider runtime={runtime}>
        <SessionProvider me={me} runtime={runtime} navigate={() => {}}>
          <AccessProvider config={API_ONLY} capabilities={caps} migrated={migrated}>
            <AchillesProvider dataSource={source}>
              <TooltipProvider>
                <ServerRequests open={open} teamId={teamId} />
              </TooltipProvider>
            </AchillesProvider>
          </AccessProvider>
        </SessionProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  return { tree, client, open };
}

export function mountRequests(runtime: AppRuntime, opts: MountOptions = {}) {
  const setup = requestsTree(runtime, opts);
  const rendered = render(setup.tree());
  return { ...setup, ...rendered };
}

export interface HeaderCall {
  key: string;
  body: unknown;
  headers: Record<string, string>;
}

/** Like scriptedRuntime, but records request headers (needed to assert Idempotency-Key retries). */
export function scriptedRuntimeWithHeaders(
  routes: Record<string, (body: unknown) => Response | Promise<Response>>,
  opts: { migrated?: string[] } = {},
) {
  const calls: HeaderCall[] = [];
  const fetch = async (input: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${input}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => { headers[name.toLowerCase()] = value; });
    calls.push({ key, body, headers });
    const route = routes[key];
    return route ? route(body) : envelope(404, 'not_found');
  };
  const runtime = createAppRuntime(API_ONLY, null, {
    fetch,
    migrated: opts.migrated ?? ['approvals', 'tasks', 'contacts'],
  });
  return { runtime, calls, routes };
}
