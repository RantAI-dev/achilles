import { useMemo, useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AccessProvider } from '../../../../api/AccessProvider';
import { createFetchTransport, type Transport, type TransportRequest } from '../../../../api/http';
import type { DemoNotifyDraft } from '../../../../api/demoRuntimeTypes';
import { demoRuntime } from '../../../../api/demoRuntime';
import { RuntimeProvider, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../store/AchillesContext';

export interface RecordedCall {
  method: string;
  path: string;
  body: unknown;
}

export function makeDemoRuntime(
  recorded?: RecordedCall[],
  onNotify?: (draft: DemoNotifyDraft) => void,
): RuntimeHandle {
  const demo = demoRuntime!;
  const demoT = createFetchTransport({ fetch: demo.fetch, baseUrl: '' });
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      recorded?.push({ method: req.method, path: req.path, body: req.body });
      return demoT.request<T>(req);
    },
  };
  return {
    router: { auth: transport, forFeature: () => transport, external: () => demo.fetch },
    setActingUser: (userId: string) => demo.fetch.setActingUser(userId),
    resetDemo: () => {},
    ws: demo.ws,
    notifyDemo: onNotify,
  };
}

export interface MountOptions {
  recorded?: RecordedCall[];
  onNotify?: (draft: DemoNotifyDraft) => void;
  access?: { mode?: 'demo' | 'api'; hybrid?: boolean; capabilities?: string[] };
  client?: QueryClient;
}

export function Providers({ children, options = {} }: { children: ReactNode; options?: MountOptions }) {
  const runtime = useMemo(() => makeDemoRuntime(options.recorded, options.onNotify), [options.recorded, options.onNotify]);
  const [client] = useState(
    () => options.client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const access = useMemo(
    () =>
      options.access
        ? {
            mode: options.access.mode ?? ('api' as const),
            hybrid: options.access.hybrid ?? false,
            capabilities: options.access.capabilities ?? [],
          }
        : { mode: 'demo' as const, hybrid: false, capabilities: [] as string[] },
    [options.access]
  );
  return (
    <AccessProvider config={access} capabilities={access.capabilities}>
      <RuntimeProvider runtime={runtime}>
        <QueryClientProvider client={client}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>{children}</TooltipProvider>
          </AchillesProvider>
        </QueryClientProvider>
      </RuntimeProvider>
    </AccessProvider>
  );
}
