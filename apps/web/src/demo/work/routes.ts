import { CONTEXT_ROUTES } from './contexts';
import { CATALOG_ROUTES } from './catalog';
import { ITEM_ROUTES } from './items';
import { DELIVERY_ROUTES } from './delivery';
import { RESOURCE_ROUTES } from './resources';
import type { WorkRoutes } from './state';

export const WORK_ROUTES: WorkRoutes = [
  ...CONTEXT_ROUTES, ...CATALOG_ROUTES, ...ITEM_ROUTES, ...DELIVERY_ROUTES, ...RESOURCE_ROUTES,
];
