import type { DemoRuntime } from '../api/demoRuntimeTypes';
import { createStoreRosterSource } from './media/rosterSource';
import { createSimulatedAdapter } from './media/simulatedSession';
import { demoNotify, setDemoNotifyStore } from './notifyBridge';
import { seedWorkspaceDataSource } from './seedDataSource';
import { createContractSocketClass } from './socket';
import { DemoStore } from './store';
import { buildDemoMe, createDemoFetchWithStore, DEFAULT_DEMO_USER } from './transport';
import { createDemoWs } from './ws';

export function createDemoRuntime(): DemoRuntime {
  const store = new DemoStore();
  setDemoNotifyStore(store);
  const fetch = createDemoFetchWithStore(store);
  const WebSocketImpl = createContractSocketClass(store);
  return {
    seedDataSource: seedWorkspaceDataSource,
    fetch,
    initialMe: buildDemoMe(DEFAULT_DEMO_USER),
    ws: createDemoWs({ fetch, WebSocketImpl }),
    notify: (draft) => demoNotify(draft, { store }),
    mediaAdapter: createSimulatedAdapter(createStoreRosterSource(store)),
  };
}
