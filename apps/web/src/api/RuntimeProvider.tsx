import { createContext, useContext, type ReactNode } from 'react';
import type { FeatureKey } from './access';
import { demoRuntime } from './demoRuntime';
import { ApiError } from './errors';
import { createFetchTransport, type Transport } from './http';
import type { AppRuntime } from './runtime';

/** What views need from the runtime: the per-feature transports and the demo persona hooks. */
export type RuntimeHandle = Pick<AppRuntime, 'router' | 'setActingUser' | 'resetDemo'>;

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
      router: { auth: transport, forFeature: () => transport },
      setActingUser: (userId) => demo?.fetch.setActingUser(userId),
      resetDemo: () => demo?.fetch.reset(),
    };
  }
  return fallback;
}

const RuntimeContext = createContext<RuntimeHandle | null>(null);

export function RuntimeProvider({ runtime, children }: { runtime: RuntimeHandle; children: ReactNode }) {
  return <RuntimeContext.Provider value={runtime}>{children}</RuntimeContext.Provider>;
}

export function useRuntime(): RuntimeHandle {
  return useContext(RuntimeContext) ?? fallbackRuntime();
}

/** The transport one feature's calls use; the router picks server, demo or 404 on every call. */
export function useFeatureTransport(key: FeatureKey): Transport {
  return useRuntime().router.forFeature(key);
}
