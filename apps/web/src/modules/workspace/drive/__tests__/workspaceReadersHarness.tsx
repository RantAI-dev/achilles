// Shared mounting pieces for the workspace-readers DOM tests: the demo door with every
// request recorded, helpers to create server rows the seed data does not have, and one
// render wrapper (demo transport, seed context) so each test mounts only what it needs.
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { AccessProvider } from '../../../../api/AccessProvider';
import type { ApiConfig } from '../../../../api/config';
import { createAppRuntime } from '../../../../api/runtime';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import { createDemoRuntime } from '../../../../demo';
import { DemoStore } from '../../../../demo/store';
import { isClosedKind } from '../../../../lib/closedKinds';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import usersFixture from '../../../../demo/fixtures/users.json';
import { AchillesProvider } from '../../../../store/AchillesContext';
import type { WorkspaceDataSource } from '../../../../data/dataSource';
import { TooltipProvider } from '../../../../components/ui/tooltip';

export const personaId = (email: string) => usersFixture.find((u) => u.email === email)!.id;
export const ALEX_ID = personaId('alex@rantai.test');
export const JORDAN_ID = personaId('jordan@rantai.test');
export const ROADMAP_ID = 'b62e0f49-9497-5dc1-b67e-ab41b5e8633d';

export type FetchFn = (path: string, init?: RequestInit) => Promise<Response>;
export type Intercept = (
  path: string,
  base: FetchFn,
  init?: RequestInit
) => Promise<Response> | Response | null;

export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** A refused answer: the api layer reads 403/404 as "the server will not show this". */
export const refused = (status = 404) =>
  new Response(
    JSON.stringify({
      error: {
        code: status === 403 ? 'permission_denied' : 'not_found',
        message: 'Not available.',
        requestId: 't1',
      },
    }),
    { status, headers: { 'content-type': 'application/json' } }
  );

export interface ReaderSetup {
  recorded: string[];
  demo: ReturnType<typeof createDemoRuntime>;
  api: <T>(method: string, path: string, body?: unknown) => Promise<T>;
  createAsset: (kind: string, title: string) => Promise<string>;
  createSpace: (body: Record<string, unknown>) => Promise<string>;
}

/** A fresh demo door whose fetch is recorded and, where a test needs it, intercepted. */
export function readerSetup(intercept?: Intercept): ReaderSetup {
  const store = new DemoStore();
  const demo = createDemoRuntime(store);
  // Seed rows carry the instant the door was made, and Recent breaks a tie by id. A row made in
  // that same millisecond may sort below them, so each new row waits for a later one.
  let lastRowAt = Date.now();
  const recorded: string[] = [];
  const base = demo.fetch;
  const wrapped: FetchFn = async (path, init) => {
    recorded.push(path);
    const hit = await intercept?.(path, base, init);
    return hit ?? base(path, init);
  };
  demo.fetch = Object.assign(wrapped, { reset: base.reset, setActingUser: base.setActingUser });
  const api = async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await base(path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status >= 300) throw new Error(`${method} ${path} answered ${res.status}`);
    return (await res.json()) as T;
  };
  return {
    recorded,
    demo,
    api,
    createAsset: async (kind, title) => {
      while (Date.now() <= lastRowAt) await tick(1);
      // A closed kind is made behind the API, as a row written before the closure.
      const closed = isClosedKind(kind);
      const row = await api<{ id: string }>('POST', '/v1/workspace/assets', {
        kind: closed ? 'base' : kind,
        title,
        spaceId: null,
      });
      if (closed) store.workspace.assets.get(row.id)!.kind = kind;
      lastRowAt = Date.now();
      return row.id;
    },
    createSpace: async (body) => {
      const row = await api<{ id: string }>('POST', '/v1/workspace/spaces', body);
      return row.id;
    },
  };
}

export const workspaceCalls = (recorded: string[]) =>
  recorded.filter((p) => p.includes('/v1/workspace/'));

interface RenderOptions {
  capabilities?: string[];
  config?: ApiConfig;
  dataSource?: WorkspaceDataSource;
  client?: QueryClient;
}

/** The node on the demo door: real transport, recorded fetch, seed context unless overridden. */
export function renderOnDemo(setup: ReaderSetup, node: ReactNode, opts: RenderOptions = {}) {
  const runtime = createAppRuntime(
    { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' },
    setup.demo
  );
  const capabilities = opts.capabilities ?? [];
  const config = opts.config ?? { mode: 'demo', hybrid: false };
  return render(
    <QueryClientProvider
      client={opts.client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={config} capabilities={capabilities} migrated={capabilities}>
          <AchillesProvider dataSource={opts.dataSource ?? seedWorkspaceDataSource}>
            <TooltipProvider>{node}</TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}
