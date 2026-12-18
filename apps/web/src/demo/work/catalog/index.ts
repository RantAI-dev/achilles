import type { WorkRoutes } from '../state';
import { AREA_ROUTES } from './areas';
import { FEATURE_REF_ROUTES } from './featureRefs';
import { FEATURE_ROUTES } from './features';
import { FOLLOWUP_ROUTES } from './followups';
import { GOAL_ROUTES } from './goals';
import { METRIC_ROUTES } from './metrics';
import { OPPORTUNITY_ROUTES } from './opportunities';
import { RELEASE_ROUTES } from './releases';

/** Every `/v1` route owned by the Work catalog domain; `transport.ts` merges these into the router. */
export const CATALOG_ROUTES: WorkRoutes = [
  ...AREA_ROUTES,
  ...FEATURE_ROUTES,
  ...FEATURE_REF_ROUTES,
  ...OPPORTUNITY_ROUTES,
  ...RELEASE_ROUTES,
  ...GOAL_ROUTES,
  ...METRIC_ROUTES,
  ...FOLLOWUP_ROUTES,
];
