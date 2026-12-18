import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { WorkProject } from '../../../../../api/clients/work/contexts';
import type { TransportRequest } from '../../../../../api/http';
import { AccessProvider } from '../../../../../api/AccessProvider';
import { RuntimeProvider } from '../../../../../api/RuntimeProvider';
import { API_ONLY, scriptedRuntime } from '../../../../../auth/__tests__/fakeServer';
import { seedWorkspaceDataSource } from '../../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../../store/AchillesContext';
import { ServerDelivery } from '..';
import type { ServerDestination, ServerDeliveryProps } from '../../contract';

export const CURRENT_USER = '94bcde57-5863-5a56-8dac-48bc39c90cef';
export const RECIPIENT = 'bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e';

export function makeProject(overrides: Partial<WorkProject> = {}): WorkProject {
  return {
    id: 'p',
    key: 'PRJ',
    name: 'Launch Project',
    description: 'Deliver the launch.',
    color: '#4C8DFF',
    visibility: 'company',
    leadId: CURRENT_USER,
    ownerTeamId: null,
    memberIds: [CURRENT_USER, RECIPIENT],
    state: 'active',
    version: 1,
    targetOn: '2026-12-15',
    baselineTargetOn: '2026-12-10',
    budgetAccess: 'manage',
    ...overrides,
  };
}

export function page(data: unknown[]) {
  return Response.json({ data, nextCursor: null });
}

export function directoryPage(names: Array<{ id: string; displayName: string; role?: string }> = [
  { id: CURRENT_USER, displayName: 'Alex Morgan', role: 'owner' },
  { id: RECIPIENT, displayName: 'Sam Lee', role: 'member' },
]) {
  return () => page(names.map(entry => ({
    id: entry.id,
    displayName: entry.displayName,
    email: `${entry.id}@test.local`,
    jobTitle: '',
    role: entry.role ?? 'member',
    teamIds: [],
  })));
}

export function mountDelivery(
  project: WorkProject,
  tab: string,
  runtime: ReturnType<typeof scriptedRuntime>['runtime'],
  capabilities: string[] = ['tasks', 'contacts'],
) {
  runtime.setCapabilities(capabilities);
  const destinations: ServerDestination[] = [];
  const open: ServerDeliveryProps['open'] = destination => { destinations.push(destination); };
  const ui: ReactNode = (
    <RuntimeProvider runtime={runtime}>
      <AccessProvider config={API_ONLY} capabilities={capabilities} migrated={['tasks', 'contacts']}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <ServerDelivery project={project} tab={tab} open={open} />
        </AchillesProvider>
      </AccessProvider>
    </RuntimeProvider>
  );
  const result = render(ui);
  return { ...result, destinations };
}

export function instrumentRequests(runtime: ReturnType<typeof scriptedRuntime>['runtime']) {
  const requests: TransportRequest[] = [];
  const original = runtime.router.forFeature.bind(runtime.router);
  runtime.router.forFeature = key => {
    const transport = original(key);
    return {
      request: async <T,>(req: TransportRequest): Promise<T> => {
        requests.push(req);
        return transport.request<T>(req);
      },
    };
  };
  return requests;
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
