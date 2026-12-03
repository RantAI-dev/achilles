import type { DemoRuntime } from '../api/demoRuntimeTypes';
import { seedWorkspaceDataSource } from './seedDataSource';
import { buildDemoMe, createDemoFetch, DEFAULT_DEMO_USER } from './transport';
import { createDemoWs } from './ws';

export function createDemoRuntime(): DemoRuntime {
  return {
    seedDataSource: seedWorkspaceDataSource,
    fetch: createDemoFetch(),
    initialMe: buildDemoMe(DEFAULT_DEMO_USER),
    ws: createDemoWs(),
  };
}
