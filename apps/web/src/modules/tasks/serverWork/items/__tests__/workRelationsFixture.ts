import type { components } from '../../../../../api/schema.gen';
import {
  createMockServer,
  type MockServer,
  type MockServerOptions,
  type Recorded,
} from './mockServer';

type Schemas = components['schemas'];
type FeatureSummary = Schemas['FeatureSummary'];
type FeatureDetail = Schemas['FeatureDetail'];

export const FEATURE_1 = '0193b2c4-aaaa-7aaa-8aaa-aaaaaaaaaaa1';
export const FEATURE_2 = '0193b2c4-aaaa-7aaa-8aaa-aaaaaaaaaaa2';
export const FEATURE_3 = '0193b2c4-aaaa-7aaa-8aaa-aaaaaaaaaaa3';

export function featureSummary(
  id: string,
  name: string,
  overrides: Partial<FeatureSummary> = {},
): FeatureSummary {
  return {
    id,
    productId: '0193b2c4-4444-7444-8444-444444444441',
    areaId: 'area-1',
    name,
    description: `${name} description`,
    ownerId: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90',
    parentId: null,
    stage: 'discovery',
    stageReason: '',
    migrationMessage: '',
    effectiveOn: null,
    createdAt: '2026-12-10T08:30:00.000Z',
    updatedAt: '2026-12-10T08:30:00.000Z',
    version: 1,
    ...overrides,
  };
}

export function featureDetail(feature: FeatureSummary): FeatureDetail {
  return {
    ...feature,
    decisions: [],
    documents: [],
    linkedWorkItemIds: [],
    subfeatureIds: [],
    usedByIds: [],
    dependencyIds: [],
    stageReason: feature.stageReason ?? '',
  };
}

export interface RelationsServerOptions extends MockServerOptions {
  featurePageSize?: number;
  features?: FeatureSummary[];
}

export type RelationsServer = MockServer & {
  features: Map<string, FeatureSummary>;
};

type Intercept = (req: Recorded) => Response | null | Promise<Response | null>;

function defaultFeatures(productId: string): FeatureSummary[] {
  return [
    featureSummary(FEATURE_1, 'Unified SSO', { productId }),
    featureSummary(FEATURE_2, 'Audit log', { productId }),
    featureSummary(FEATURE_3, 'Billing export', { productId }),
  ];
}

/** MockServer with the catalog feature search/detail routes added through the public intercept seam. */
export function createRelationsServer(options: RelationsServerOptions = {}): RelationsServer {
  const base = createMockServer(options);
  const productId = '0193b2c4-4444-7444-8444-444444444441';
  const features = new Map<string, FeatureSummary>();
  for (const feature of options.features ?? defaultFeatures(productId)) {
    features.set(feature.id, feature);
  }
  let custom: Intercept | null = null;

  const handleFeatureRoutes = (req: Recorded): Response | null => {
    if (req.method !== 'GET') return null;
    const listMatch = /^\/v1\/products\/([^/]+)\/features$/.exec(req.pathname);
    if (listMatch) {
      const pid = decodeURIComponent(listMatch[1]!);
      const q = (req.search.get('q') ?? '').trim().toLowerCase();
      let rows = [...features.values()].filter((feature) => feature.productId === pid);
      if (q) rows = rows.filter((feature) => feature.name.toLowerCase().includes(q));
      const limit =
        options.featurePageSize ?? Math.min(Number(req.search.get('limit') ?? 50), 100);
      const offset = Number(req.search.get('cursor') ?? '0') || 0;
      const page = rows.slice(offset, offset + limit);
      const nextCursor = offset + limit < rows.length ? String(offset + limit) : null;
      return base.json({ data: page, nextCursor });
    }
    const detailMatch = /^\/v1\/features\/([^/]+)$/.exec(req.pathname);
    if (detailMatch) {
      const feature = features.get(decodeURIComponent(detailMatch[1]!));
      if (!feature) return base.apiError(404, 'not_found', 'Not found.');
      return base.json(featureDetail(feature));
    }
    return null;
  };

  base.setIntercept(async (req) => {
    const intercepted = custom ? await custom(req) : null;
    if (intercepted) return intercepted;
    return handleFeatureRoutes(req);
  });

  return {
    ...base,
    features,
    setIntercept(fn: Intercept | null) {
      custom = fn;
      base.setIntercept(async (req) => {
        const intercepted = custom ? await custom(req) : null;
        if (intercepted) return intercepted;
        return handleFeatureRoutes(req);
      });
    },
  };
}
