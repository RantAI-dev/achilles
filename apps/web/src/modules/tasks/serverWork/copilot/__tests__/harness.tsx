import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { AccessProvider } from '../../../../../api/AccessProvider';
import { RuntimeProvider } from '../../../../../api/RuntimeProvider';
import { createAppRuntime } from '../../../../../api/runtime';
import {
  API_ONLY,
  ME,
  scriptedRuntime,
  type MeResponse,
  type Route,
} from '../../../../../auth/__tests__/fakeServer';
import { emptyDataSource } from '../../../../../data/emptySnapshot';
import { AchillesProvider, useAchilles } from '../../../../../store/AchillesContext';
import { ServerWorkCopilot } from '..';
import type { WorkItemDetail, WorkItemSummary } from '../../../../../api/clients/work/items';
import type {
  WorkProduct,
  WorkProject,
  WorkTeamSummary,
} from '../../../../../api/clients/work/contexts';
import type { DirectoryEntryResponse } from '../../../../../api/clients/contacts';

export const OWNER_ID = ME.user.id;
export const MEMBER_ID = 'user-jordan';
export const OTHER_ID = 'user-jordan-other';
export const PROJECT_Q4 = 'project-q4';
export const PROJECT_WEB = 'project-web';
export const PRODUCT_ID = 'product-achilles';
export const TEAM_ID = 'team-eng';
export const TASK_ID = 'task-1';
export const T0 = '2026-12-10T08:30:00.000Z';

export const PROJECT_1: WorkProject = {
  id: PROJECT_Q4,
  key: 'Q4L',
  name: 'Q4 Launch',
  description: 'Launch project',
  color: '#2563eb',
  visibility: 'company',
  leadId: OWNER_ID,
  memberIds: [OWNER_ID, MEMBER_ID],
  state: 'active',
  version: 1,
  ownerTeamId: null,
  targetOn: null,
  baselineTargetOn: null,
  budgetAccess: null,
};

export const PROJECT_2: WorkProject = {
  ...PROJECT_1,
  id: PROJECT_WEB,
  key: 'WEB',
  name: 'Website',
  description: 'Site project',
  color: '#059669',
  version: 2,
};

export const PRODUCT_1: WorkProduct = {
  id: PRODUCT_ID,
  name: 'Achilles',
  visibility: 'company',
  ownerId: OWNER_ID,
  memberIds: [OWNER_ID],
  vision: 'One workspace',
  audience: 'Teams',
  version: 1,
  isArchived: false,
};

export const TEAM_1 = {
  id: TEAM_ID,
  name: 'Engineering',
  handle: 'engineering',
  description: 'Builds the product',
  leadId: OWNER_ID,
  memberCount: 2,
  isMember: true,
  isPinned: false,
  openCount: 0,
  contextCount: 0,
  canManageMembers: true,
  canManageWorkflow: true,
} as WorkTeamSummary;

export const DIRECTORY_1: DirectoryEntryResponse[] = [
  {
    id: OWNER_ID,
    displayName: 'Ada Owner',
    email: 'ada@lovelace.dev',
    role: 'owner',
    jobTitle: 'Product lead',
    teamIds: [TEAM_ID],
  },
  {
    id: MEMBER_ID,
    displayName: 'Jordan Member',
    email: 'jordan@rantai.test',
    role: 'member',
    jobTitle: 'Engineer',
    teamIds: [TEAM_ID],
  },
  {
    id: OTHER_ID,
    displayName: 'Jordan Other',
    email: 'other@rantai.test',
    role: 'member',
    jobTitle: 'Designer',
    teamIds: [],
  },
];

export function makeSummary(over: Partial<WorkItemSummary> = {}): WorkItemSummary {
  return {
    id: TASK_ID,
    key: 'WRK-2',
    title: 'Review onboarding copy',
    typeKey: 'task',
    category: 'todo',
    priority: 'medium',
    projectId: PROJECT_Q4,
    teamId: null,
    parentId: null,
    assigneeId: MEMBER_ID,
    reporterId: OWNER_ID,
    startOn: null,
    dueOn: '2026-12-20',
    publishOn: null,
    publishedAt: null,
    labels: [],
    isArchived: false,
    isBlocked: false,
    hasRestrictedBlockers: false,
    childDoneCount: 0,
    childTotalCount: 0,
    version: 1,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

export function makeDetail(over: Partial<WorkItemDetail> = {}): WorkItemDetail {
  const summary = makeSummary();
  return {
    id: summary.id,
    key: summary.key,
    title: summary.title,
    description: '',
    acceptance: '',
    typeKey: summary.typeKey,
    category: summary.category,
    priority: summary.priority,
    projectId: summary.projectId,
    teamId: summary.teamId,
    parentId: summary.parentId,
    assigneeId: summary.assigneeId,
    reporterId: summary.reporterId,
    startOn: summary.startOn,
    dueOn: summary.dueOn,
    publishOn: summary.publishOn,
    publishedAt: summary.publishedAt,
    labels: [],
    fieldValues: {},
    isArchived: false,
    isBlocked: false,
    hasRestrictedBlockers: false,
    childDoneCount: 0,
    childTotalCount: 0,
    productIds: [],
    featureIds: [],
    blockedByIds: [],
    blockingIds: [],
    relatedIds: [],
    duplicateOfId: null,
    childIds: [],
    watcherIds: [],
    checklist: [],
    productContributions: [],
    capabilities: {
      canEdit: true,
      canMove: true,
      canReparent: true,
      canTransition: true,
      canManageLinks: true,
      canComment: true,
      canPromoteChecklist: true,
    },
    version: 1,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

export function ok(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r-test' },
  });
}

export function fail(status: number, code: string, message = 'Request failed.'): Response {
  return new Response(
    JSON.stringify({ error: { code, message, requestId: 'r-test' } }),
    { status, headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r-test' } },
  );
}

export interface FixtureOptions {
  projects?: WorkProject[];
  products?: WorkProduct[];
  teams?: WorkTeamSummary[];
  directory?: DirectoryEntryResponse[];
  items?: WorkItemSummary[];
  extra?: Record<string, Route>;
}

export function routesFor(options: FixtureOptions = {}): Record<string, Route> {
  const projects = options.projects ?? [PROJECT_1, PROJECT_2];
  const routes: Record<string, Route> = {
    'GET /v1/projects?limit=100': () => ok({ data: projects, nextCursor: null }),
    'GET /v1/products?limit=100': () =>
      ok({ data: options.products ?? [PRODUCT_1], nextCursor: null }),
    'GET /v1/work-teams?limit=100': () =>
      ok({ data: options.teams ?? [TEAM_1], nextCursor: null }),
    'GET /v1/contacts/directory?limit=200': () =>
      ok({ data: options.directory ?? DIRECTORY_1, nextCursor: null }),
    'GET /v1/work-items?archive=exclude&limit=100': () =>
      ok({ data: options.items ?? [], nextCursor: null }),
  };
  for (const project of projects) {
    routes[`GET /v1/projects/${project.id}`] = () => ok(project);
  }
  return { ...routes, ...(options.extra ?? {}) };
}

export function ActiveModuleProbe() {
  const app = useAchilles();
  return <output data-testid="active-module">{app.activeModule}</output>;
}

export interface MountOptions {
  role?: 'owner' | 'member' | 'guest';
  capabilities?: string[];
  migrated?: string[];
}

function meFor(role: 'owner' | 'member' | 'guest'): MeResponse {
  return {
    ...ME,
    user: { ...ME.user, displayName: 'Ada Owner' },
    organization: { ...ME.organization, role },
    capabilities: [],
  };
}

export function mountCopilot(
  routes: Record<string, Route>,
  options: MountOptions = {},
) {
  const capabilities = options.capabilities ?? ['tasks'];
  const migrated = options.migrated ?? capabilities;
  const scripted = scriptedRuntime(routes, { migrated });
  scripted.runtime.setCapabilities(capabilities);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider runtime={scripted.runtime}>
        <AccessProvider config={API_ONLY} capabilities={capabilities} migrated={migrated}>
          <AchillesProvider dataSource={emptyDataSource(meFor(options.role ?? 'owner'))}>
            <ActiveModuleProbe />
            <ServerWorkCopilot />
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>,
  );
  return { ...scripted, queryClient, view };
}

export interface HeaderCall {
  key: string;
  body: unknown;
  headers: Record<string, string>;
}

export function mountWithHeaders(
  routes: Record<string, Route>,
  options: MountOptions = {},
) {
  const capabilities = options.capabilities ?? ['tasks'];
  const migrated = options.migrated ?? capabilities;
  const calls: HeaderCall[] = [];
  const fetch = async (input: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${input}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const headers = Object.fromEntries(
      Array.from(new Headers(init?.headers).entries()).map(([name, value]) => [
        name.toLowerCase(),
        value,
      ]),
    );
    calls.push({ key, body, headers });
    const route = routes[key];
    return route ? route(body) : fail(404, 'not_found');
  };
  const runtime = createAppRuntime(API_ONLY, null, { fetch, migrated });
  runtime.setCapabilities(capabilities);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={capabilities} migrated={migrated}>
          <AchillesProvider dataSource={emptyDataSource(meFor(options.role ?? 'owner'))}>
            <ActiveModuleProbe />
            <ServerWorkCopilot />
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>,
  );
  return { runtime, calls, queryClient, view };
}
