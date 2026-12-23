// The app runtime's part of document sync: the socket of a door, and the lazy load of the sync client.
// Numbers are the items of the plan.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createDemoRuntime } from '../../demo';
import type { ApiConfig } from '../config';
import type { DocSocketClass } from '../docSocket';
import { type AppRuntime, createAppRuntime, type DocSyncModule } from '../runtime';
import { FakeWebSocket, fakeWebSocketClass as fakeClass } from './fakeWebSocket';

const origWebSocket = globalThis.WebSocket;

beforeEach(() => {
  FakeWebSocket.instances = [];
  FakeWebSocket.throwOnConstruct = false;
});

afterEach(() => {
  globalThis.WebSocket = origWebSocket;
});

const LAUNCH = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
const DEMO: ApiConfig = { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' };
const API: ApiConfig = { mode: 'api', hybrid: false, apiBaseUrl: 'https://app.example.com', wsBaseUrl: 'wss://app.example.com/' };

function noFetch(): Promise<Response> {
  throw new Error('no network in this test');
}

/** A demo runtime whose document socket only records the URLs it is asked for. */
function recordingDemo() {
  const urls: string[] = [];
  class Recording extends FakeWebSocket {
    constructor(url: string) {
      super(url);
      urls.push(url);
    }
  }
  return { urls, demo: { ...createDemoRuntime(), DocWebSocket: Recording as unknown as DocSocketClass } };
}

// Plan 32.
describe('createDocSocket', () => {
  test('opens the server socket on the api door, and refuses while the feature is hidden', () => {
    globalThis.WebSocket = fakeClass;
    const runtime = createAppRuntime(API, null, { fetch: noFetch });
    expect(() => runtime.createDocSocket('plan')).toThrow();
    expect(FakeWebSocket.instances).toEqual([]);
    runtime.setCapabilities(['docs.versions']);
    runtime.createDocSocket('a/b plan');
    expect(FakeWebSocket.instances.map((ws) => ws.url)).toEqual(['wss://app.example.com/v1/crdt/a%2Fb%20plan/ws']);
  });

  test('opens the demo class on the demo door', () => {
    globalThis.WebSocket = fakeClass;
    const { urls, demo } = recordingDemo();
    createAppRuntime(DEMO, demo, { fetch: noFetch }).createDocSocket('plan');
    expect(urls.map((url) => new URL(url, 'http://demo.invalid').pathname)).toEqual(['/v1/crdt/plan/ws']);
    // The recording class is the only socket made: the browser's was not used.
    expect(FakeWebSocket.instances.length).toBe(1);
  });
});

// Plan 33.
describe('loadDocSessions', () => {
  const real = () => import('../../lib/docSync/sessions');

  test('imports on the first call only and gives every caller the same list', async () => {
    let imports = 0;
    const runtime = createAppRuntime(DEMO, createDemoRuntime(), {
      fetch: noFetch,
      importDocSync: () => {
        imports += 1;
        return real();
      },
    });
    expect(imports).toBe(0);
    const [first, second] = await Promise.all([runtime.loadDocSessions(), runtime.loadDocSessions()]);
    expect(second).toBe(first);
    expect(await runtime.loadDocSessions()).toBe(first);
    expect(imports).toBe(1);
  });

  test('tries again after an import that failed', async () => {
    let attempt = 0;
    const runtime = createAppRuntime(DEMO, createDemoRuntime(), {
      fetch: noFetch,
      importDocSync: (): Promise<DocSyncModule> => {
        attempt += 1;
        return attempt === 1 ? Promise.reject(new Error('chunk not fetched')) : real();
      },
    });
    await expect(runtime.loadDocSessions()).rejects.toThrow('chunk not fetched');
    const sessions = await runtime.loadDocSessions();
    expect(await runtime.loadDocSessions()).toBe(sessions);
    expect(attempt).toBe(2);
  });

  async function goesLive(runtime: AppRuntime): Promise<void> {
    const sessions = await runtime.loadDocSessions();
    const { session } = sessions.open(runtime.initialMe!.user.id, LAUNCH, 'Launch plan');
    const deadline = Date.now() + 3000;
    while (session.getSnapshot().phase !== 'live') {
      if (Date.now() > deadline) throw new Error(`still ${session.getSnapshot().phase}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    sessions.destroyAll();
  }

  // The list reads and tickets through the door of `docs.versions`, and opens that door's socket.
  test('a session of the demo door goes live', async () => {
    // Bun's navigator does not say whether it is online.
    const before = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine');
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, value: true });
    try {
      await goesLive(createAppRuntime(DEMO, createDemoRuntime(), { fetch: noFetch }));
    } finally {
      if (before) Object.defineProperty(globalThis.navigator, 'onLine', before);
      else Reflect.deleteProperty(globalThis.navigator, 'onLine');
    }
  });
});
