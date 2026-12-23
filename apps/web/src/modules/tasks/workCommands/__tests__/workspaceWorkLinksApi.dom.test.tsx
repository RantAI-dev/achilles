import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { AccessProvider } from '../../../../api/AccessProvider';
import type { TransportRequest } from '../../../../api/http';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import {
  API_ONLY,
  ME,
  scriptedRuntime,
  type Route,
} from '../../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { WorkspaceWorkLinks } from '../../../workspace/WorkspaceWorkLinks';
import { detailOf } from '../../serverWork/items/__tests__/mockFixtures';

const DOC_ID = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
const API_ITEM_ID = '0193b2c4-6666-7666-8666-666666666671';
const REVERSE_PATH = `GET /v1/work-resource-links?sourceModule=workspace&resourceType=document&resourceId=${DOC_ID}`;
const DETAIL_PATH = `GET /v1/work-items/${API_ITEM_ID}`;
const UNLINK_PATH = `DELETE /v1/work-items/${API_ITEM_ID}/resource-links/link-1?expectedVersion=3`;

const MIGRATED = ['tasks', 'workspace'];
const CAPABILITIES = ['tasks', 'workspace'];

function ok(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r-test' },
  });
}

let latestApp: ReturnType<typeof useAchilles> | null = null;

function Probe() {
  latestApp = useAchilles();
  return null;
}

function mount(ui: ReactNode, routes: Record<string, Route>) {
  const scripted = scriptedRuntime(routes, { migrated: MIGRATED });
  scripted.runtime.setCapabilities(CAPABILITIES);
  const requests: TransportRequest[] = [];
  const original = scripted.runtime.router.forFeature.bind(scripted.runtime.router);
  scripted.runtime.router.forFeature = ((key) => {
    const transport = original(key);
    return {
      request: async <T,>(req: TransportRequest): Promise<T> => {
        requests.push(req);
        return transport.request<T>(req);
      },
    };
  }) as typeof scripted.runtime.router.forFeature;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider runtime={scripted.runtime}>
        <AccessProvider
          config={API_ONLY}
          capabilities={CAPABILITIES}
          migrated={MIGRATED}
        >
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              {ui}
              <Probe />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>,
  );
  return { scripted, requests, queryClient };
}

beforeEach(() => {
  resetAllStores();
  latestApp = null;
  window.history.replaceState(null, '', '/workspace');
});

afterEach(() => cleanup());

describe('WorkspaceWorkLinks API reverse links', () => {
  it('reads readable reverse links from the API, opens and unlinks them, and ignores demo tasks in API mode', async () => {
    const user = userEvent.setup();
    let linked = true;
    const routes: Record<string, Route> = {
      [REVERSE_PATH]: () =>
        ok({
          data: linked
            ? [
                {
                  linkId: 'link-1',
                  itemId: API_ITEM_ID,
                  itemKey: 'WRK-77',
                  title: 'API linked work',
                  category: 'todo',
                  relation: 'reference',
                  hasOpenAccess: true,
                  hasDetachAccess: true,
                  createdAt: '2026-12-10T08:30:00.000Z',
                },
              ]
            : [],
          nextCursor: null,
        }),
      [DETAIL_PATH]: () => ok(detailOf(API_ITEM_ID, 'WRK-77', { title: 'API linked work', version: 3 })),
      [UNLINK_PATH]: () => {
        linked = false;
        return new Response(null, { status: 204 });
      },
    };
    const { requests } = mount(<WorkspaceWorkLinks assetId={DOC_ID} kind="doc" />, routes);

    expect(await screen.findByRole('button', { name: 'Open WRK-77 in Work' })).toBeTruthy();
    // Demo tasks linked to the same asset in seed data never leak through on an API Work door.
    expectAbsent(screen.queryByRole('button', { name: 'Open Q4L-201 in Work' }));
    expect(
      requests.some(
        (request) =>
          request.method === 'GET' &&
          request.path ===
            `/v1/work-resource-links?sourceModule=workspace&resourceType=document&resourceId=${DOC_ID}`,
      ),
    ).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Open WRK-77 in Work' }));
    await waitFor(() => expect(latestApp!.activeModule).toBe('tasks'));
    expect(new URLSearchParams(window.location.search).get('item')).toBe(API_ITEM_ID);

    await user.click(screen.getByRole('button', { name: 'Unlink WRK-77' }));
    await waitFor(() =>
      expectAbsent(screen.queryByRole('button', { name: 'Open WRK-77 in Work' })),
    );
    expect(
      requests.some(
        (request) =>
          request.method === 'DELETE' &&
          request.path ===
            `/v1/work-items/${API_ITEM_ID}/resource-links/link-1?expectedVersion=3`,
      ),
    ).toBe(true);
  }, 20000);

  it('queries the matching resourceType for a Base asset', async () => {
    const BASE_ID = 'b62e0f49-9497-5dc1-b67e-ab41b5e8633d';
    const routes: Record<string, Route> = {
      [`GET /v1/work-resource-links?sourceModule=workspace&resourceType=base&resourceId=${BASE_ID}`]:
        () =>
          ok({
            data: [
              {
                linkId: 'link-base',
                itemId: API_ITEM_ID,
                itemKey: 'WRK-78',
                title: 'Base link',
                category: 'todo',
                relation: 'reference',
                hasOpenAccess: true,
                hasDetachAccess: false,
                createdAt: '2026-12-10T08:30:00.000Z',
              },
            ],
            nextCursor: null,
          }),
    };
    mount(<WorkspaceWorkLinks assetId={BASE_ID} kind="base" />, routes);
    expect(await screen.findByRole('button', { name: 'Open WRK-78 in Work' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Unlink WRK-78' }));
  }, 20000);
});
