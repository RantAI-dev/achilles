import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { AccessProvider } from '../../../../../api/AccessProvider';
import type { TransportRequest } from '../../../../../api/http';
import { RuntimeProvider } from '../../../../../api/RuntimeProvider';
import {
  API_ONLY,
  ME,
  envelope,
  scriptedRuntime,
  type Route,
} from '../../../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../../../components/ui/tooltip';
import { emptyDataSource } from '../../../../../data/emptySnapshot';
import { getChatNavSnapshot } from '../../../../chat/state/chatNav';
import { getChatMessageFocusSnapshot } from '../../../../chat/state/chatMessageNav';
import { getMeetingsNavSnapshot } from '../../../../meetings/state/meetingsNav';
import { getMeetingActionFocusSnapshot } from '../../../../meetings/state/meetingActionFocus';
import { useCalendarUiStore } from '../../../../../store/calendarUiStore';
import { AchillesProvider, useAchilles } from '../../../../../store/AchillesContext';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { detailOf, T0 } from '../../items/__tests__/mockFixtures';
import { ServerItemResources } from '..';

const ITEM_ID = '0193b2c4-6666-7666-8666-666666666662';
const CONV_ID = '0193b2c4-4444-7444-8444-444444444401';
const MTG_ID = '0193b2c4-5555-7555-8555-555555555501';
const RESTRICTED_ID = '0193b2c4-8888-7888-8888-888888888888';

function ok(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r-test' },
  });
}

function instrument(runtime: ReturnType<typeof scriptedRuntime>['runtime']) {
  const requests: TransportRequest[] = [];
  const original = runtime.router.forFeature.bind(runtime.router);
  runtime.router.forFeature = ((key) => {
    const transport = original(key);
    return {
      request: async <T,>(req: TransportRequest): Promise<T> => {
        requests.push(req);
        return transport.request<T>(req);
      },
    };
  }) as typeof runtime.router.forFeature;
  return requests;
}

let latestApp: ReturnType<typeof useAchilles> | null = null;

function Probe() {
  latestApp = useAchilles();
  return null;
}

function mountResources(ui: ReactNode, routes: Record<string, Route>) {
  const scripted = scriptedRuntime(routes, {
    migrated: ['tasks', 'contacts', 'chat', 'meetings', 'calendar', 'workspace', 'mail'],
  });
  scripted.runtime.setCapabilities(['tasks', 'contacts', 'chat', 'meetings', 'calendar', 'workspace', 'mail']);
  const requests = instrument(scripted.runtime);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider runtime={scripted.runtime}>
        <AccessProvider
          config={API_ONLY}
          capabilities={['tasks', 'contacts', 'chat', 'meetings', 'calendar', 'workspace', 'mail']}
          migrated={['tasks', 'contacts', 'chat', 'meetings', 'calendar', 'workspace', 'mail']}
        >
          <AchillesProvider dataSource={emptyDataSource(ME)}>
            <TooltipProvider>
              <ServerItemResources item={detailOf(ITEM_ID, 'WRK-2', { version: 3 })} />
              <Probe />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  return { ...view, scripted, requests, queryClient };
}

function linkRow(overrides: Record<string, unknown>) {
  return {
    id: 'l-1',
    linkId: 'l-1',
    itemId: ITEM_ID,
    relation: 'reference',
    source: {
      sourceModule: 'meetings',
      resourceType: 'meeting',
      resourceId: MTG_ID,
      partType: 'action_item',
      partId: 'act-1',
      revisionId: null,
    },
    title: 'Launch sync',
    restricted: false,
    hasOpenAccess: true,
    hasDetachAccess: true,
    capabilities: { hasOpenAccess: true, hasDetachAccess: true },
    itemVersion: 3,
    createdAt: T0,
    ...overrides,
  };
}

const ORIGIN_CHAT = linkRow({
  id: 'l-origin',
  linkId: 'l-origin',
  relation: 'origin',
  source: {
    sourceModule: 'chat',
    resourceType: 'channel',
    resourceId: CONV_ID,
    partType: 'message',
    partId: 'msg-1',
    revisionId: null,
  },
  title: 'Product Team',
  hasDetachAccess: false,
  capabilities: { hasOpenAccess: true, hasDetachAccess: false },
});

const RESTRICTED_ORIGIN = {
  id: null,
  linkId: null,
  itemId: ITEM_ID,
  relation: 'origin',
  // The server sends nulls for a restricted origin; the marker must ignore any metadata anyway.
  source: {
    sourceModule: 'workspace',
    resourceType: 'document',
    resourceId: RESTRICTED_ID,
    partType: null,
    partId: null,
    revisionId: null,
  },
  title: 'Secret restricted title',
  restricted: true,
  hasOpenAccess: false,
  hasDetachAccess: false,
  capabilities: { hasOpenAccess: false, hasDetachAccess: false },
  itemVersion: 3,
  createdAt: T0,
};

const LIST_PATH = `GET /v1/work-items/${ITEM_ID}/resource-links`;
const DELETE_PATH = `DELETE /v1/work-items/${ITEM_ID}/resource-links/l-1?expectedVersion=3`;

beforeEach(() => {
  resetAllStores();
  latestApp = null;
  window.history.replaceState(null, '', '/tasks');
});

afterEach(() => cleanup());

describe('Server Work item resources', () => {
  it('shows restricted origin markers without metadata, opens sources, and only unlinks authorized non-origin references', async () => {
    const user = userEvent.setup();
    let rows = [ORIGIN_CHAT, linkRow({}), RESTRICTED_ORIGIN];
    const routes: Record<string, Route> = {
      [LIST_PATH]: () => ok({ data: rows, nextCursor: null }),
      [DELETE_PATH]: () => {
        rows = rows.filter((row) => row.id !== 'l-1');
        return new Response(null, { status: 204 });
      },
    };
    const { container, requests } = mountResources(null, routes);

    expect(await screen.findByText('Product Team')).toBeTruthy();
    expect(screen.getByText('Launch sync')).toBeTruthy();
    expect(screen.getByText('Restricted source')).toBeTruthy();
    expect(container.innerHTML).not.toContain(RESTRICTED_ID);
    expect(container.innerHTML).not.toContain('Secret restricted title');
    expectAbsent(screen.queryByRole('button', { name: /Open original Secret/ }));
    expectAbsent(screen.queryByRole('button', { name: 'Unlink Product Team' }));
    expectAbsent(screen.queryByRole('button', { name: 'Unlink Restricted source' }));
    expect(screen.getAllByRole('button', { name: /^Unlink / })).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Open original Product Team' }));
    expect(latestApp!.activeModule).toBe('chat');
    expect(getChatNavSnapshot().activeConversationId).toBe(CONV_ID);
    expect(getChatMessageFocusSnapshot()).toMatchObject({
      conversationId: CONV_ID,
      messageId: 'msg-1',
    });
    await user.click(screen.getByRole('button', { name: 'Open original Launch sync' }));
    expect(latestApp!.activeModule).toBe('meetings');
    expect(getMeetingsNavSnapshot().activeMeetingId).toBe(MTG_ID);
    expect(getMeetingActionFocusSnapshot()).toMatchObject({
      meetingId: MTG_ID,
      actionItemId: 'act-1',
    });

    await user.click(screen.getByRole('button', { name: 'Unlink Launch sync' }));
    await waitFor(() => expectAbsent(screen.queryByText('Launch sync')));
    expect(screen.getByText('Product Team')).toBeTruthy();
    expect(screen.getByText('Restricted source')).toBeTruthy();
    expect(screen.getByText(/Reference removed/)).toBeTruthy();

    const deletes = requests.filter((request) => request.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.path).toBe(
      `/v1/work-items/${ITEM_ID}/resource-links/l-1?expectedVersion=3`
    );
    expect(
      requests
        .filter((request) => request.method === 'DELETE')
        .every((request) => request.path.startsWith(`/v1/work-items/${ITEM_ID}/resource-links`))
    ).toBe(true);
    expect(requests.filter((request) => request.method === 'GET').length).toBeGreaterThanOrEqual(2);
  }, 20000);

  it('focuses a Calendar event, opens exact Workspace assets and labels container-only or unavailable targets', async () => {
    const user = userEvent.setup();
    const CAL_ID = '0193b2c4-9999-7999-8999-999999999991';
    const DOC_ID = '0193b2c4-9999-7999-8999-999999999992';
    const BLOCK_ID = 'block-1';
    const rows = [
      linkRow({
        id: 'l-cal',
        linkId: 'l-cal',
        source: {
          sourceModule: 'calendar',
          resourceType: 'event',
          resourceId: CAL_ID,
          partType: null,
          partId: null,
          revisionId: null,
        },
        title: 'Launch review',
      }),
      linkRow({
        id: 'l-doc',
        linkId: 'l-doc',
        source: {
          sourceModule: 'workspace',
          resourceType: 'document',
          resourceId: DOC_ID,
          partType: null,
          partId: null,
          revisionId: null,
        },
        title: 'Launch brief',
      }),
      linkRow({
        id: 'l-block',
        linkId: 'l-block',
        source: {
          sourceModule: 'workspace',
          resourceType: 'document',
          resourceId: DOC_ID,
          partType: 'block',
          partId: BLOCK_ID,
          revisionId: null,
        },
        title: 'Launch brief block',
      }),
      linkRow({
        id: 'l-mail',
        linkId: 'l-mail',
        source: {
          sourceModule: 'mail',
          resourceType: 'thread',
          resourceId: 'thread-1',
          partType: null,
          partId: null,
          revisionId: null,
        },
        title: 'Launch mail',
      }),
      linkRow({
        id: 'l-hidden',
        linkId: 'l-hidden',
        hasOpenAccess: false,
        source: {
          sourceModule: 'meetings',
          resourceType: 'meeting',
          resourceId: MTG_ID,
          partType: null,
          partId: null,
          revisionId: null,
        },
        title: 'Hidden meeting',
      }),
    ];
    mountResources(null, {
      [LIST_PATH]: () => ok({ data: rows, nextCursor: null }),
    });
    expect(await screen.findByText('Launch review')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Open original Launch review' }));
    expect(latestApp!.activeModule).toBe('calendar');
    expect(useCalendarUiStore.getState().focusEvent).toEqual({ id: CAL_ID, parentId: null });

    await user.click(screen.getByRole('button', { name: 'Open original Launch brief' }));
    expect(latestApp!.activeModule).toBe('workspace');
    expect(latestApp!.activeAssetId).toBe(DOC_ID);

    const container = screen.getByRole('button', { name: 'Open document Launch brief block' });
    expect(container.getAttribute('title')).toContain('latest version');
    await user.click(container);
    expect(latestApp!.activeAssetId).toBe(DOC_ID);

    expectAbsent(screen.queryByRole('button', { name: /Open original Launch mail/ }));
    expect(screen.getByRole('button', { name: 'Open Mail Launch mail' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /Open .*Hidden meeting/ }));
  }, 20000);

  it('denies navigation to a source whose module is hidden for the viewer', async () => {
    const routes: Record<string, Route> = {
      [LIST_PATH]: () => ok({ data: [ORIGIN_CHAT], nextCursor: null }),
    };
    const scripted = scriptedRuntime(routes, { migrated: ['tasks'] });
    scripted.runtime.setCapabilities(['tasks']);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <RuntimeProvider runtime={scripted.runtime}>
          <AccessProvider config={API_ONLY} capabilities={['tasks']} migrated={['tasks']}>
            <AchillesProvider dataSource={emptyDataSource(ME)}>
              <TooltipProvider>
                <ServerItemResources item={detailOf(ITEM_ID, 'WRK-2', { version: 3 })} />
              </TooltipProvider>
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    expect(await screen.findByText('Product Team')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /Open original Product Team/ }));
  }, 20000);

  it('reloads on a version conflict and shows a clear error without removing the reference', async () => {
    const user = userEvent.setup();
    const routes: Record<string, Route> = {
      [LIST_PATH]: () => ok({ data: [linkRow({})], nextCursor: null }),
      [DELETE_PATH]: () =>
        envelope(409, 'conflict', { message: 'The work item changed. Reload and try again.' }),
    };
    const { requests } = mountResources(null, routes);
    expect(await screen.findByText('Launch sync')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Unlink Launch sync' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The work item changed. Reload and try again.');
    expect(alert.textContent).toContain('Latest versions were loaded');
    expect(screen.getByText('Launch sync')).toBeTruthy();
    expect(requests.filter((request) => request.method === 'GET').length).toBeGreaterThanOrEqual(2);
  }, 20000);
});
