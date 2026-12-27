import type { DemoRuntime } from '../api/demoRuntimeTypes';
import { attachDemoCallPeers } from './callPeers';
import { seedFileVersions } from './fileVersionsSeed';
import { seedMeetingSchedule } from './meetingScheduleSeed';
import { resolveChannelWorkspaceIntersection } from './channelWorkspaceIntersection';
import orgFixture from './fixtures/org.json';
import { createStoreRosterSource } from './media/rosterSource';
import { createSimulatedAdapter } from './media/simulatedSession';
import { createDemoDocSocketClass } from './docSocket';
import { demoNotify, setDemoNotifyStore } from './notifyBridge';
import { seedWorkspaceDataSource } from './seedDataSource';
import { createContractSocketClass } from './socket';
import { DemoStore } from './store';
import { buildDemoMe, createDemoFetchWithStore, DEFAULT_DEMO_USER } from './transport';
import { createDemoWs } from './ws';

/** Tests pass their own store to arrange state the API cannot reach, such as an old `createdAt`. */
export function createDemoRuntime(store: DemoStore = new DemoStore()): DemoRuntime {
  setDemoNotifyStore(store);
  const fetch = createDemoFetchWithStore(store);
  // Door 1 only: the simulated colleagues answer calls. The contract transport never gets them.
  attachDemoCallPeers(fetch, store, orgFixture.id, DEFAULT_DEMO_USER.id);
  const WebSocketImpl = createContractSocketClass(store);
  return {
    seedDataSource: seedWorkspaceDataSource,
    fetch,
    showExampleFiles: () => {
      const seed = (s: DemoStore) => {
        seedFileVersions(s);
        seedMeetingSchedule(s);
      };
      store.seedExamples = seed;
      seed(store);
    },
    initialMe: buildDemoMe(DEFAULT_DEMO_USER),
    ws: createDemoWs({ fetch, WebSocketImpl }),
    DocWebSocket: createDemoDocSocketClass(store),
    notify: (draft) => demoNotify(draft, { store }),
    resolveChannelWorkspaceIntersection: (channelId, callerId, candidateAssetIds) =>
      resolveChannelWorkspaceIntersection(store, channelId, callerId, candidateAssetIds),
    mediaAdapter: createSimulatedAdapter(createStoreRosterSource(store)),
  };
}
