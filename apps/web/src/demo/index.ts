import type { DemoRuntime } from '../api/demoRuntimeTypes';
import { seedWorkspaceDataSource } from './seedDataSource';
import { createContractSocketClass } from './socket';
import { DemoStore } from './store';
import { buildDemoMe, createDemoFetchWithStore, DEFAULT_DEMO_USER } from './transport';
import { createDemoWs } from './ws';

export function createDemoRuntime(): DemoRuntime {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store);
  const WebSocketImpl = createContractSocketClass(store);
  return {
    seedDataSource: seedWorkspaceDataSource,
    fetch,
    initialMe: buildDemoMe(DEFAULT_DEMO_USER),
    ws: createDemoWs({ fetch, WebSocketImpl }),
  };
}
