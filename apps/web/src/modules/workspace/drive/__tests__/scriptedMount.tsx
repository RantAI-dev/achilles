// Mounts one Drive component on the scripted API door, signed in as `me`, with the app store
// around it when the component reads the store.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { API_ONLY, ME, scriptedRuntime, type MeResponse, type Route } from '../../../../auth/__tests__/fakeServer';
import { SessionContext } from '../../../../auth/SessionContext';
import { AccessProvider } from '../../../../api/AccessProvider';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../store/AchillesContext';

export function scriptedMount(
  node: ReactNode,
  routes: Record<string, Route>,
  { me = ME, store = false }: { me?: MeResponse; store?: boolean } = {}
) {
  const { runtime, calls } = scriptedRuntime(routes, { migrated: ['workspace'] });
  runtime.setCapabilities(['workspace']);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={['workspace']} migrated={['workspace']}>
          <SessionContext.Provider value={{ me, signOut: async () => {} }}>
            {store ? <AchillesProvider dataSource={seedWorkspaceDataSource}>{children}</AchillesProvider> : children}
          </SessionContext.Provider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  return { ...render(node, { wrapper }), calls };
}
