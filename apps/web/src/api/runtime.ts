import type { WorkspaceDataSource, WorkspaceSnapshot } from '../data/dataSource';
import { emptyDataSource, meToUserProfile } from '../data/emptySnapshot';
import { type FeatureKey, type FeatureRoute, routeFeature } from './access';
import { expandCapabilities } from './capabilities';
import type { ApiConfig } from './config';
import type { DemoNotifyDraft, DemoRuntime } from './demoRuntimeTypes';
import { openDocSocket } from './docSocket';
import { askBeforeLosingText } from '../lib/docSync/leaveGuard';
import type { DocSocket } from '../lib/docSync/types';
import { createFetchTransport, type FetchLike } from './http';
import { createLiveKitAdapter } from './media/livekitSession';
import type { MediaSessionAdapter } from './media/mediaSession';
import { MIGRATED_MODULES } from './migratedModules';
import { createTransportRouter, type TransportRouter } from './router';
import type { components } from './schema.gen';
import { createBrowserWs, noopWs, type WsState, type WsTransport } from './ws';

type MeResponse = components['schemas']['MeResponse'];
type WsTicketResponse = components['schemas']['WsTicketResponse'];
type DocSessions = import('../lib/docSync/sessions').DocSessions;

/** What `loadDocSessions` imports on its first call. */
export type DocSyncModule = Pick<typeof import('../lib/docSync/sessions'), 'createDocSessions'>;

export interface AppRuntimeDeps {
  fetch?: FetchLike;
  onUnauthorized?: () => void;
  migrated?: readonly string[];
  /** Stands in for the import of the sync client, so a test can make it fail. */
  importDocSync?: () => Promise<DocSyncModule>;
}

export interface AppRuntime {
  config: ApiConfig;
  router: TransportRouter;
  ws: WsTransport;
  initialMe: MeResponse | null;
  setCapabilities(caps: readonly string[]): void;
  route(key: FeatureKey): FeatureRoute;
  /** Demo door only: the demo transport acts as this persona. Elsewhere it does nothing. */
  setActingUser(userId: string): void;
  /** Restores the demo transport's store when there is one (demo door and hybrid). */
  resetDemo(): void;
  /** Sends a demo-only notification when the notifications route is `demo`. */
  notifyDemo(draft: DemoNotifyDraft): void;
  mediaAdapter(): MediaSessionAdapter;
  /** A document socket on the door that serves `docs.versions`; a hidden route throws. */
  createDocSocket(assetId: string): DocSocket;
  /** The sync client, imported on the first call. Every caller gets the same list. */
  loadDocSessions(): Promise<DocSessions>;
  /** The list, once a call of `loadDocSessions` has made it. Loads nothing. */
  loadedDocSessions(): DocSessions | null;
  createDataSource(me: MeResponse): WorkspaceDataSource;
}

function createRoutedWs(options: {
  browserWs: WsTransport;
  demoWs: WsTransport | null;
  route: (key: FeatureKey) => FeatureRoute;
}): WsTransport {
  const { browserWs, demoWs, route } = options;
  let activeWs: WsTransport | null = null;
  const frameHandlers = new Set<(frame: unknown) => void>();
  const resyncHandlers = new Set<() => void>();

  function bindTarget(target: WsTransport): void {
    target.onFrame((frame) => {
      if (activeWs !== target) return;
      for (const handler of [...frameHandlers]) {
        handler(frame);
      }
    });
    target.onResync(() => {
      if (activeWs !== target) return;
      for (const handler of [...resyncHandlers]) {
        handler();
      }
    });
  }

  bindTarget(browserWs);
  if (demoWs) {
    bindTarget(demoWs);
  }

  // The socket carries chat events, presence, and notifications. The server names `chat` and
  // `notifications` in its capabilities and no `presence`, so routing on `presence` alone would
  // leave api mode without a socket.
  function resolveWs(): WsTransport {
    const targets = [route('chat'), route('presence'), route('notifications')];
    if (targets.includes('api')) return browserWs;
    if (targets.includes('demo')) return demoWs ?? noopWs;
    return noopWs;
  }

  return {
    connect() {
      const next = resolveWs();
      if (activeWs !== null && activeWs !== next) {
        activeWs.disconnect();
      }
      activeWs = next;
      activeWs.connect();
    },
    disconnect() {
      activeWs?.disconnect();
    },
    send(frame: object) {
      activeWs?.send(frame);
    },
    onFrame(handler: (frame: unknown) => void) {
      frameHandlers.add(handler);
      return () => {
        frameHandlers.delete(handler);
      };
    },
    onResync(handler: () => void) {
      resyncHandlers.add(handler);
      return () => {
        resyncHandlers.delete(handler);
      };
    },
    state(): WsState {
      if (activeWs !== null) {
        return activeWs.state();
      }
      return resolveWs() === noopWs ? 'closed' : 'idle';
    },
  };
}

/**
 * A `notifyDemo` that only writes when the `notifications` route is `demo`; every other route
 * makes the write a no-op (docs/cutover.md, "Two doors"). Shared by the app runtime and the
 * provider-less fallback in RuntimeProvider, which runs on the demo door.
 */
export function createNotifyDemo(
  route: (key: FeatureKey) => FeatureRoute,
  notify: ((draft: DemoNotifyDraft) => void) | undefined
): (draft: DemoNotifyDraft) => void {
  return (draft) => {
    if (route('notifications') !== 'demo') return;
    notify?.(draft);
  };
}

function createHybridDataSource(demo: DemoRuntime, me: MeResponse): WorkspaceDataSource {
  return {
    id: `api-hybrid:${me.user.id}`,
    mode: 'api',
    loadInitialSnapshot: (): WorkspaceSnapshot => {
      const base = demo.seedDataSource.loadInitialSnapshot();
      const identity = meToUserProfile(me);
      const hasMatch = base.users.some((u) => u.id === me.user.id);
      const users = hasMatch
        ? base.users.map((u) =>
            u.id === me.user.id
              ? {
                  ...u,
                  email: identity.email,
                  name: identity.name,
                  initials: identity.initials,
                  orgRole: identity.orgRole,
                }
              : u
          )
        : [...base.users, identity];

      return {
        ...base,
        organization: {
          ...base.organization,
          id: me.organization.id,
          name: me.organization.name,
        },
        users,
        defaultUserId: me.user.id,
      };
    },
  };
}

/**
 * Builds the app's transport router, socket and data-source factory from `ApiConfig` and the
 * optional `DemoRuntime` (`null` in api-only builds).
 */
export function createAppRuntime(
  config: ApiConfig,
  demo: DemoRuntime | null,
  deps: AppRuntimeDeps = {}
): AppRuntime {
  if (demo === null && (config.mode === 'demo' || config.hybrid)) {
    throw new Error('DemoRuntime is required in demo or hybrid mode.');
  }

  // Wrap globalThis.fetch because a bare reference throws "Illegal invocation" in browsers.
  const fetchFn: FetchLike = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const migrated = deps.migrated ?? MIGRATED_MODULES;
  let capabilities: readonly string[] = [];

  const route = (key: FeatureKey): FeatureRoute =>
    routeFeature(key, {
      mode: config.mode,
      hybrid: config.hybrid,
      capabilities,
      migrated,
    });

  const apiTransport = createFetchTransport({
    fetch: fetchFn,
    baseUrl: config.apiBaseUrl,
    onUnauthorized: deps.onUnauthorized,
  });

  const demoTransport = demo
    ? createFetchTransport({
        fetch: demo.fetch,
        baseUrl: '',
      })
    : null;

  const router = createTransportRouter({
    auth: config.mode === 'api' ? apiTransport : demoTransport!,
    api: apiTransport,
    demo: demoTransport,
    demoExternal: demo?.fetch ?? null,
    route,
  });

  // A ticket lives 30 seconds and works once (docs/realtime.md), so every connect attempt asks again.
  const browserWs = createBrowserWs({
    url: `${config.wsBaseUrl}/v1/ws`,
    fetchTicket: async () => {
      const res = await apiTransport.request<WsTicketResponse>({ method: 'POST', path: '/v1/ws-ticket' });
      return res.ticket;
    },
  });

  const ws = createRoutedWs({
    browserWs,
    demoWs: demo?.ws ?? null,
    route,
  });

  let liveKitAdapter: MediaSessionAdapter | undefined;
  let docSessionsPromise: Promise<DocSessions> | null = null;
  let docSessions: DocSessions | null = null;
  const createDocSocket = (assetId: string): DocSocket => {
    const target = route('docs.versions');
    const encoded = encodeURIComponent(assetId);
    if (target === 'api') {
      const base = config.wsBaseUrl.replace(/\/+$/, '');
      return openDocSocket(`${base}/v1/crdt/${encoded}/ws`);
    }
    if (target === 'demo') {
      if (!demo?.DocWebSocket) {
        throw new Error('Demo DocWebSocket is not configured.');
      }
      return openDocSocket(`ws://demo.invalid/v1/crdt/${encoded}/ws`, demo.DocWebSocket);
    }
    throw new Error('Document sockets are not available.');
  };
  return {
    config,
    router,
    ws,
    initialMe: config.mode === 'demo' ? demo!.initialMe : null,
    setCapabilities(caps: readonly string[]) {
      capabilities = expandCapabilities(caps);
    },
    route,
    setActingUser(userId: string) {
      if (config.mode !== 'demo') return;
      demo!.fetch.setActingUser(userId);
      // The demo socket authenticates as the acting user, so a persona switch reconnects it.
      if (ws.state() === 'open' || ws.state() === 'connecting') {
        ws.disconnect();
        ws.connect();
      }
    },
    resetDemo() {
      demo?.fetch.reset();
    },
    notifyDemo: createNotifyDemo(route, demo?.notify),
    mediaAdapter(): MediaSessionAdapter {
      const target = route('meetings');
      if (target === 'api') {
        // One adapter per runtime, so hooks that depend on it keep a stable identity across renders.
        liveKitAdapter ??= createLiveKitAdapter();
        return liveKitAdapter;
      }
      if (target === 'demo') {
        if (!demo?.mediaAdapter) {
          throw new Error('Demo mediaAdapter is not configured.');
        }
        return demo.mediaAdapter;
      }
      throw new Error('Meetings media is not available.');
    },
    createDocSocket,
    loadDocSessions(): Promise<DocSessions> {
      if (!docSessionsPromise) {
        const load = deps.importDocSync ?? (() => import('../lib/docSync/sessions'));
        docSessionsPromise = load()
          .then(async (mod) => {
            const { createBrowserDocDeps } = await import('../lib/docSync/browserDeps');
            docSessions = mod.createDocSessions(
              createBrowserDocDeps({
                transport: router.forFeature('docs.versions'),
                openSocket: createDocSocket,
              })
            );
            askBeforeLosingText(docSessions);
            return docSessions;
          })
          .catch((err) => {
            docSessionsPromise = null;
            throw err;
          });
      }
      return docSessionsPromise;
    },
    loadedDocSessions: () => docSessions,
    createDataSource(me: MeResponse): WorkspaceDataSource {
      if (config.mode === 'demo') {
        return demo!.seedDataSource;
      }
      if (config.hybrid) {
        return createHybridDataSource(demo!, me);
      }
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      return emptyDataSource(me, origin);
    },
  };
}
