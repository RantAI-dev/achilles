import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { createAppRuntime } from '../../../api/runtime';
import type { DemoFetch } from '../../../api/demoRuntimeTypes';
import { createDemoRuntime } from '../../../demo';
import type { TransportRequest } from '../../../api/http';
import { resetObjectUrlRefCounts } from '../../../api/queries/objectUrls';

/** Room A of the demo seed; it has two photos (demo/fixtures/room-media.json). */
export const DEMO_ROOM_A_ID = 'd8dea1f5-83c9-5ba0-879c-a4dbc7cf84d4';
export const DEMO_ROOM_A_NAME = 'Room A · Boardroom';

/**
 * Answers a demo request itself, or returns null to let the demo answer it. HTTP requests only: the
 * demo's sockets and call peers keep the unwrapped fetch.
 */
export type DemoOverride = (path: string, init?: RequestInit) => Response | null;

export interface DemoRenderOptions {
  /** Fails chosen demo HTTP requests. */
  override?: DemoOverride;
  /** Sees every JSON request the feature transports send (method, path, body), before the demo answers it. */
  onRequest?: (req: TransportRequest) => void;
}

/** Renders `ui` on the demo door, as the demo's owner, with the calendar settings module on. */
export function renderOnDemo(ui: ReactNode, { override, onRequest }: DemoRenderOptions = {}) {
  const demo = createDemoRuntime();
  if (override) {
    const base = demo.fetch;
    const wrapped = (path: string, init?: RequestInit) =>
      Promise.resolve(override(path, init) ?? base(path, init));
    demo.fetch = Object.assign(wrapped, { reset: base.reset, setActingUser: base.setActingUser }) as DemoFetch;
  }
  const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
  if (onRequest) {
    const { router } = runtime;
    const forFeature = router.forFeature.bind(router);
    router.forFeature = (key) => {
      const transport = forFeature(key);
      return {
        request: (req) => {
          onRequest(req);
          return transport.request(req);
        },
      };
    };
  }
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider
          config={{ mode: 'demo', hybrid: false }}
          capabilities={['calendar', 'calendar.settings']}
          migrated={['calendar', 'calendar.settings']}
        >
          {ui}
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

/** A file that starts with the PNG signature, so the browser and the demo both read it as a PNG. */
export function pngFile(name = 'lobby.png'): File {
  const bytes = new Uint8Array(96);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  return new File([bytes], name, { type: 'image/png' });
}

/**
 * The browser pieces the demo's media needs in the DOM test environment: object URLs, and `fetch` for the
 * `file:` URLs the demo fixtures load from (the DOM environment's fetch refuses them). Returns the restore.
 */
export function stubMediaBrowser(): () => void {
  const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL, fetch: globalThis.fetch };
  let next = 0;
  URL.createObjectURL = () => `blob:room-media-${++next}`;
  URL.revokeObjectURL = () => {};
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    // The fixture bytes are not checked here; a short buffer stands in for them.
    if (url.startsWith('file:')) {
      return new Response(new Uint8Array(96), { headers: { 'content-type': 'image/webp' } });
    }
    return original.fetch(input, init);
  }) as typeof fetch;
  return () => {
    // A held URL outlives the test, and the next file in this process would see it revoked.
    resetObjectUrlRefCounts();
    URL.createObjectURL = original.create;
    URL.revokeObjectURL = original.revoke;
    globalThis.fetch = original.fetch;
  };
}
