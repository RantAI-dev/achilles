import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MIGRATED_MODULES } from '../../../../../api/migratedModules';
import { AccessProvider } from '../../../../../api/AccessProvider';
import { RuntimeProvider } from '../../../../../api/RuntimeProvider';
import { createAppRuntime } from '../../../../../api/runtime';
import { API_ONLY, envelope } from '../../../../../auth/__tests__/fakeServer';
import { seedWorkspaceDataSource } from '../../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../../store/AchillesContext';
import type { ServerDestination, ServerNavigation } from '../../contract';
import { ServerCatalog } from '../index';
import type { FeatureDetail, FeatureSummary, Opportunity, ProductArea, ReleaseDetail } from '../client';

export const SNAPSHOT = seedWorkspaceDataSource.loadInitialSnapshot();
export const CURRENT_USER = SNAPSHOT.users.find((user) => user.id === SNAPSHOT.defaultUserId) ?? SNAPSHOT.users[0];

function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r-test' },
  });
}

export function page<T>(data: T[]) {
  return jsonResponse({ data, nextCursor: null });
}

export function ok<T>(value: T, status = 200) {
  return jsonResponse(value, status);
}

export function conflict() {
  return envelope(409, 'conflict', { message: 'The resource changed.' });
}

export type RouteHandler = (
  body: unknown,
  headers: Record<string, string>,
) => Response | Promise<Response>;

export interface RecordedCall {
  key: string;
  body: any;
  headers: Record<string, string>;
}

/** What the document picker needs beside Work: the Docs module and one empty answer for each list. */
export const WITH_DOCS = ['tasks', 'workspace'];

export function documentRoutes(docs: { id: string; title: string }[], search = ''): Record<string, RouteHandler> {
  const list = (view: string, rows: unknown[]): [string, RouteHandler] => [
    `GET /v1/workspace/assets?view=${view}&limit=10${search}&kind=doc&sort=-updatedAt`,
    () => page(rows),
  ];
  return Object.fromEntries([
    ['GET /v1/workspace/spaces?limit=100', () => page([])],
    list('my_drive', docs.map((doc) => ({ ...doc, kind: 'doc', updatedAt: '2026-12-01T00:00:00.000Z' }))),
    list('shared_with_me', []),
  ]);
}

export function runtimeWith(routes: Record<string, RouteHandler>, options: { capabilities?: string[] } = {}) {
  const calls: RecordedCall[] = [];
  const fetch = async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const key = `${method} ${input}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const headers = Object.fromEntries(
      Array.from(new Headers(init?.headers).entries()).map(([name, value]) => [name.toLowerCase(), value]),
    );
    calls.push({ key, body, headers });
    const handler = routes[key];
    return handler ? handler(body, headers) : envelope(404, 'not_found');
  };
  const migrated = options.capabilities?.includes('workspace') ? [...MIGRATED_MODULES, 'tasks' as const] : ['tasks' as const];
  const runtime = createAppRuntime(API_ONLY, null, { fetch, migrated });
  runtime.setCapabilities(options.capabilities ?? ['tasks']);
  return { runtime, calls, routes };
}

export function mountCatalog(
  product: typeof PRODUCT,
  tab: string,
  runtime: ReturnType<typeof runtimeWith>['runtime'],
  capabilities: string[] = ['tasks'],
  probe: ReactNode = null,
) {
  const destinations: ServerDestination[] = [];
  const open: ServerNavigation['open'] = (destination) => {
    destinations.push(destination);
  };
  const ui: ReactNode = (
    <RuntimeProvider runtime={runtime}>
      <AccessProvider
        config={API_ONLY}
        capabilities={capabilities}
        migrated={capabilities.includes('workspace') ? [...MIGRATED_MODULES, 'tasks'] : ['tasks']}
      >
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <ServerCatalog product={product} tab={tab} open={open} />
          {probe}
        </AchillesProvider>
      </AccessProvider>
    </RuntimeProvider>
  );
  const result = render(ui);
  return { ...result, destinations };
}

export const PRODUCT = {
  id: 'p1',
  name: 'Achilles',
  vision: 'One workspace for delivery.',
  audience: 'Cross-functional teams',
  visibility: 'company',
  ownerId: CURRENT_USER.id,
  memberIds: [CURRENT_USER.id],
  version: 1,
  isArchived: false,
};

export const PRODUCT_B = {
  ...PRODUCT,
  id: 'p2',
  name: 'TokenHub',
  vision: 'AI usage for developers.',
};

export const ARCHIVED_PRODUCT = {
  ...PRODUCT,
  id: 'p-archived',
  name: 'Legacy Product',
  isArchived: true,
};

export const AREA: ProductArea = {
  id: 'a1',
  productId: PRODUCT.id,
  name: 'Productivity',
  description: 'Core work',
  isDefault: true,
  isArchived: false,
  version: 1,
  createdAt: '2026-12-01T08:00:00.000Z',
  updatedAt: '2026-12-01T08:00:00.000Z',
};

export const AREA_2: ProductArea = {
  ...AREA,
  id: 'a2',
  name: 'Administration',
  isDefault: false,
};

export const ROOT_FEATURE: FeatureSummary = {
  id: 'f1',
  productId: PRODUCT.id,
  areaId: AREA.id,
  parentId: null,
  name: 'Work',
  description: 'Coordinate delivery across departments.',
  stage: 'live',
  stageReason: '',
  migrationMessage: '',
  effectiveOn: null,
  ownerId: CURRENT_USER.id,
  version: 1,
  createdAt: '2026-12-01T08:00:00.000Z',
  updatedAt: '2026-12-01T08:00:00.000Z',
};

export const CHILD_FEATURE: FeatureSummary = {
  ...ROOT_FEATURE,
  id: 'f2',
  parentId: ROOT_FEATURE.id,
  name: 'Task Management',
  description: 'Turn requests into assigned work.',
  stage: 'beta',
};

export const FEATURE_DETAIL: FeatureDetail = {
  ...ROOT_FEATURE,
  dependencyIds: [],
  usedByIds: [],
  subfeatureIds: [CHILD_FEATURE.id],
  linkedWorkItemIds: [],
  documents: [],
  decisions: [],
};

export const PROJECT = {
  id: 'prj1',
  key: 'Q4L',
  name: 'Q4 Launch',
  description: 'Launch the release',
  color: '#2563eb',
  visibility: 'company',
  leadId: CURRENT_USER.id,
  ownerTeamId: null,
  memberIds: [CURRENT_USER.id],
  state: 'active',
  version: 1,
  targetOn: '2026-12-20',
  baselineTargetOn: '2026-12-15',
  budgetAccess: 'manage',
};

export const PRODUCT_LINK = {
  id: 'pl1',
  productId: PRODUCT.id,
  mode: 'all',
  itemIds: [],
};

export const WORK_ITEM = {
  id: 'w1',
  key: 'WRK-1',
  title: 'Ship export',
  typeKey: 'task',
  category: 'todo',
  assigneeId: CURRENT_USER.id,
  reporterId: CURRENT_USER.id,
  priority: 'high',
  projectId: PROJECT.id,
  teamId: null,
  labels: [],
  isArchived: false,
  isBlocked: false,
  hasRestrictedBlockers: false,
  childDoneCount: 0,
  childTotalCount: 0,
  version: 3,
  createdAt: '2026-12-01T08:00:00.000Z',
  updatedAt: '2026-12-01T08:00:00.000Z',
  dueOn: '2026-12-18',
  startOn: null,
  publishOn: null,
  publishedAt: null,
  parentId: null,
};

export const WORK_ITEM_2 = {
  ...WORK_ITEM,
  id: 'w2',
  key: 'WRK-2',
  title: 'Polish export',
  projectId: null,
  version: 1,
};

export function workDetail(item: typeof WORK_ITEM, featureIds: string[] = []) {
  return {
    ...item,
    acceptance: '',
    description: 'Delivery detail',
    featureIds,
    productIds: [PRODUCT.id],
    blockedByIds: [],
    blockingIds: [],
    checklist: [],
    childIds: [],
    relatedIds: ['w2'],
    duplicateOfId: null,
    watcherIds: [],
    fieldValues: {},
    capabilities: {},
    productContributions: [],
  };
}

export const OPPORTUNITY: Opportunity = {
  id: 'o1',
  productId: PRODUCT.id,
  ownerId: CURRENT_USER.id,
  problem: 'Customers cannot export reports',
  evidenceContext: 'Repeated in enterprise calls',
  sourceSummary: 'Support calls',
  priority: 'medium',
  horizon: 'next',
  stage: 'discovery',
  stageReason: '',
  rank: 0,
  resolvedReleaseId: null,
  sourceReleaseId: null,
  evidenceCount: 1,
  featureIds: [],
  projectIds: [],
  requiredItemIds: [],
  contributingReleaseIds: [],
  version: 1,
  createdAt: '2026-12-01T08:00:00.000Z',
  updatedAt: '2026-12-01T08:00:00.000Z',
};

export const EVIDENCE = {
  id: 'ev1',
  opportunityId: OPPORTUNITY.id,
  productId: PRODUCT.id,
  sourceKind: 'chat',
  sourceId: 'msg-1',
  senderLabel: 'Account team',
  summary: 'Requested CSV export',
  actorId: CURRENT_USER.id,
  recordedAt: '2026-12-02T08:00:00.000Z',
};

export const RELEASE: ReleaseDetail = {
  id: 'r1',
  productId: PRODUCT.id,
  name: '1.8',
  ownerId: CURRENT_USER.id,
  plannedOn: '2026-12-15',
  releasedAt: null,
  notes: 'First wave',
  status: 'planned',
  correctsReleaseId: null,
  version: 1,
  itemIds: [WORK_ITEM.id],
  featureIds: [ROOT_FEATURE.id],
  snapshot: null,
  createdAt: '2026-12-01T08:00:00.000Z',
  updatedAt: '2026-12-01T08:00:00.000Z',
};

export const RELEASED_RELEASE: ReleaseDetail = {
  ...RELEASE,
  status: 'released',
  version: 3,
  releasedAt: '2026-12-15T10:00:00.000Z',
  snapshot: {
    productName: PRODUCT.name,
    releaseName: '1.8',
    leadId: CURRENT_USER.id,
    plannedOn: '2026-12-15',
    releasedAt: '2026-12-15T10:00:00.000Z',
    notes: 'Frozen notes',
    releaseVersion: 2,
    confirmedBy: CURRENT_USER.id,
    items: [
      {
        itemId: WORK_ITEM.id,
        itemKey: WORK_ITEM.key,
        itemTitle: 'Frozen export title',
        itemVersion: 4,
        projectId: PROJECT.id,
        projectName: PROJECT.name,
      },
    ],
    features: [{ featureId: ROOT_FEATURE.id, featureName: 'Work at release', featureStage: 'live' }],
    decisions: [
      {
        decisionId: 'd1',
        featureId: ROOT_FEATURE.id,
        title: 'Freeze contract',
        reason: 'Audit traceability',
        actorId: CURRENT_USER.id,
      },
    ],
    opportunities: [
      { opportunityId: OPPORTUNITY.id, problem: OPPORTUNITY.problem, wasResolved: true },
    ],
  },
};
