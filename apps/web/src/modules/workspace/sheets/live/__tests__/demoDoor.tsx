// The Drive on the demo door with the real sync client, the demo's document socket and its store.
import { act, cleanup, type RenderResult } from '@testing-library/react';
import { openDocSocket } from '../../../../../api/docSocket';
import { createFetchTransport, type Transport } from '../../../../../api/http';
import type { RuntimeHandle } from '../../../../../api/RuntimeProvider';
import orgFixture from '../../../../../demo/fixtures/org.json';
import { createDemoDocSocketClass } from '../../../../../demo/docSocket';
import { SESSION_COOKIE } from '../../../../../demo/http';
import { DemoStore } from '../../../../../demo/store';
import { createDemoFetchWithStore } from '../../../../../demo/transport';
import { createBrowserDocDeps } from '../../../../../lib/docSync/browserDeps';
import { createDocSessions, type DocSessions } from '../../../../../lib/docSync/sessions';
import { mountDrive, PersonaSwitcher, type PageSetters } from '../../../drive/__tests__/demoDriveHarness';
import { SHEET_CHOICE_KEY } from '../../../docs/liveEditor';
import { BUDGET_ID } from './sheetHarness';

// The demo holds a request with a session cookie to the server's rule: it names where it comes from.
const ORIGIN = 'http://localhost:5173';

const tabs: DocSessions[] = [];

export function closeAll(): void {
  cleanup();
  for (const tab of tabs.splice(0)) tab.destroyAll();
}

/**
 * One demo server with its own store; each browser tab signs in with a session of its own, has chosen
 * the new screen of `shows.choice` and opens `shows.assetId`.
 */
export function server(shows = { choice: SHEET_CHOICE_KEY, assetId: BUDGET_ID }) {
  const store = new DemoStore();
  const demoFetch = createDemoFetchWithStore(store);
  // As the harness of the contract opens the demo's socket.
  const DemoSocket = createDemoDocSocketClass(store) as unknown as new (
    url: string,
    opts: { headers: Record<string, string> },
  ) => WebSocket;
  class DocWebSocket extends DemoSocket {
    constructor(url: string) {
      super(url, { headers: { origin: ORIGIN } });
      door.sockets += 1;
    }
  }
  let signedIn = 0;
  /** `sockets`: how many document sockets were opened on this server. */
  const door = { sockets: 0, openTab };
  return door;

  function openTab(userId: string): RenderResult {
    const token = `sheet-screen-${++signedIn}`;
    store.createSession(token, userId, orgFixture.id);
    const inner = createFetchTransport({ fetch: demoFetch, baseUrl: '' });
    const transport: Transport = {
      request: (req) =>
        inner.request({ ...req, headers: { ...req.headers, cookie: `${SESSION_COOKIE}=${token}`, origin: ORIGIN } }),
    };
    const sessions = createDocSessions(
      createBrowserDocDeps({
        transport,
        openSocket: (assetId) => openDocSocket(`ws://demo.invalid/v1/crdt/${encodeURIComponent(assetId)}/ws`, DocWebSocket),
      }),
    );
    tabs.push(sessions);
    const runtime: RuntimeHandle & { loadDocSessions(): Promise<DocSessions> } = {
      router: { auth: transport, forFeature: () => transport, external: () => demoFetch },
      setActingUser: () => {},
      resetDemo: () => {},
      loadDocSessions: () => Promise.resolve(sessions),
    };
    localStorage.setItem(shows.choice, 'on');
    const page = {} as PageSetters;
    const view = mountDrive(runtime, { extra: <PersonaSwitcher page={page} /> });
    act(() => page.switchToUser(userId));
    act(() => page.openWorkspaceAsset(shows.assetId));
    return view;
  }
}
