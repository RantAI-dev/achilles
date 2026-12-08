import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { routeFeature, type FeatureKey } from './access';
import { demoRuntime } from './demoRuntime';
import { ApiError } from './errors';
import { createFetchTransport, type Transport } from './http';
import type { MediaSessionAdapter } from './media/mediaSession';
import { createNotifyDemo, type AppRuntime } from './runtime';

/**
 * What views need from the runtime: the per-feature transports, the demo persona hooks and, for chat
 * and notifications, the socket. A handle without `ws` gets the no-op socket.
 */
export type RuntimeHandle = Pick<AppRuntime, 'router' | 'setActingUser' | 'resetDemo'> &
  Partial<Pick<AppRuntime, 'ws' | 'notifyDemo' | 'mediaAdapter'>>;

export interface RuntimeActions {
  setActingUser(userId: string): void;
  resetDemo(): void;
}

interface RuntimeContextValue {
  runtime: RuntimeHandle;
  sessionEpoch: number;
  actions: RuntimeActions;
}

const notFound: Transport = {
  request() {
    return Promise.reject(new ApiError({ status: 404, code: 'not_found', message: 'Not found.' }));
  },
};

let fallback: RuntimeHandle | null = null;

// Without a provider a view runs on the demo door, like AccessProvider's default, so a test can render
// one module alone. In an api-only build demoRuntime is null and every request is 404.
function fallbackRuntime(): RuntimeHandle {
  if (fallback === null) {
    const demo = demoRuntime;
    const transport = demo ? createFetchTransport({ fetch: demo.fetch, baseUrl: '' }) : notFound;
    fallback = {
      router: {
        auth: transport,
        forFeature: () => transport,
        external: () =>
          demo
            ? demo.fetch
            : () => Promise.reject(new ApiError({ status: 404, code: 'not_found', message: 'Not found.' })),
      },
      ws: demo?.ws,
      // The fallback runs on the demo door (see above), so notifications route to demo; the
      // shared guard decides, exactly as in createAppRuntime.
      notifyDemo: createNotifyDemo(
        (key) => routeFeature(key, { mode: 'demo', hybrid: false, capabilities: [], migrated: [] }),
        (draft) => demo?.notify?.(draft)
      ),
      setActingUser: (userId) => demo?.fetch.setActingUser(userId),
      resetDemo: () => demo?.fetch.reset(),
      mediaAdapter: () => {
        if (!demo?.mediaAdapter) {
          throw new Error('Meetings media is not available.');
        }
        return demo.mediaAdapter;
      },
    };
  }
  return fallback;
}

const fallbackActions: RuntimeActions = {
  setActingUser: (userId) => fallbackRuntime().setActingUser(userId),
  resetDemo: () => fallbackRuntime().resetDemo(),
};

const RuntimeContext = createContext<RuntimeContextValue | null>(null);

export function RuntimeProvider({ runtime, children }: { runtime: RuntimeHandle; children: ReactNode }) {
  const [sessionEpoch, setSessionEpoch] = useState(0);

  const actions = useMemo<RuntimeActions>(
    () => ({
      setActingUser(userId: string) {
        runtime.setActingUser(userId);
        setSessionEpoch((e) => e + 1);
      },
      resetDemo() {
        runtime.resetDemo();
        setSessionEpoch((e) => e + 1);
      },
    }),
    [runtime]
  );

  const value = useMemo<RuntimeContextValue>(
    () => ({ runtime, sessionEpoch, actions }),
    [runtime, sessionEpoch, actions]
  );

  return <RuntimeContext.Provider value={value}>{children}</RuntimeContext.Provider>;
}

export function useRuntime(): RuntimeHandle {
  return useContext(RuntimeContext)?.runtime ?? fallbackRuntime();
}

/** Monotonic epoch bumped on persona switch or demo reset, isolating cached directory queries. */
export function useSessionEpoch(): number {
  return useContext(RuntimeContext)?.sessionEpoch ?? 0;
}

/** Wrappers around runtime persona/reset hooks that bump `sessionEpoch` afterwards. */
export function useRuntimeActions(): RuntimeActions {
  return useContext(RuntimeContext)?.actions ?? fallbackActions;
}

/** The transport one feature's calls use; the router picks server, demo or 404 on every call. */
export function useFeatureTransport(key: FeatureKey): Transport {
  return useRuntime().router.forFeature(key);
}

/** Returns the active MediaSessionAdapter, throwing if meetings media is not configured on the runtime. */
export function useMediaAdapter(): MediaSessionAdapter {
  const adapter = useRuntime().mediaAdapter;
  if (!adapter) {
    throw new Error('mediaAdapter is not configured on this runtime.');
  }
  return adapter();
}
