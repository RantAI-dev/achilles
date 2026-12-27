import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import type { Conversation } from '../../../api/clients/chat';
import type { TransportRequest } from '../../../api/http';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { API_ONLY, ME, scriptedRuntime, tick, type Route } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { emptyDataSource } from '../../../data/emptySnapshot';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { expectAbsent } from '../../../test/expectAbsent';
import { detailOf, T0 } from '../../tasks/serverWork/items/__tests__/mockFixtures';
import { ChatMessageWorkLinks, ChatWorkProvider } from '../ChatWorkBridge';

const CONV_ID = '0193b2c4-4444-7444-8444-444444444401';
const MSG_1 = '0193b2c4-4444-7444-8444-444444444411';
const MSG_2 = '0193b2c4-4444-7444-8444-444444444412';
const MSG_3 = '0193b2c4-4444-7444-8444-444444444413';
const MSG_LATE = '0193b2c4-4444-7444-8444-444444444414';
const ITEM_1 = '0193b2c4-6666-7666-8666-666666666601';
const ITEM_2 = '0193b2c4-6666-7666-8666-666666666602';
const LINK_1 = '0193b2c4-7777-7777-8777-777777777701';
const LINK_2 = '0193b2c4-7777-7777-8777-777777777702';
const LINK_3 = '0193b2c4-7777-7777-8777-777777777703';

const MIGRATED = ['tasks', 'chat', 'contacts'];
const CAPABILITIES = ['tasks', 'chat', 'contacts'];
const CONVERSATION = { id: CONV_ID, kind: 'channel', name: 'General' } as unknown as Conversation;

function ok(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r-test' },
  });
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
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider runtime={scripted.runtime}>
        <AccessProvider config={API_ONLY} capabilities={CAPABILITIES} migrated={MIGRATED}>
          <AchillesProvider dataSource={emptyDataSource(ME)}>
            <TooltipProvider>{ui}</TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>,
  );
  return { ...view, requests };
}

function RoomTimeline() {
  const [messages, setMessages] = useState([MSG_1, MSG_2, MSG_3]);
  return (
    <ChatWorkProvider conversation={CONVERSATION}>
      <button type="button" onClick={() => setMessages((prev) => [...prev, MSG_LATE])}>
        Receive message
      </button>
      {messages.map((id) => (
        <div key={id} data-testid={`msg-${id}`}>
          <ChatMessageWorkLinks messageId={id} conversationId={CONV_ID} />
        </div>
      ))}
    </ChatWorkProvider>
  );
}

beforeEach(() => resetAllStores());
afterEach(() => cleanup());

describe('ChatWorkProvider room-level work links', () => {
  it('loads all message links in one paged room query and issues zero requests for later messages', async () => {
    const user = userEvent.setup();
    let page2Rows = [
      {
        linkId: LINK_3,
        itemId: ITEM_2,
        itemKey: 'WRK-2',
        title: 'Second task',
        category: 'todo',
        relation: 'reference',
        partType: 'message',
        partId: MSG_2,
        hasOpenAccess: true,
        hasDetachAccess: true,
        createdAt: T0,
      },
    ];
    const base = `GET /v1/work-resource-links?sourceModule=chat&resourceType=channel&resourceId=${CONV_ID}&includeParts=true&limit=100`;
    const routes: Record<string, Route> = {
      [base]: () =>
        ok({
          data: [
            {
              linkId: LINK_1,
              itemId: ITEM_1,
              itemKey: 'WRK-1',
              title: 'Shared task',
              category: 'todo',
              relation: 'origin',
              partType: 'message',
              partId: MSG_1,
              hasOpenAccess: true,
              hasDetachAccess: false,
              createdAt: T0,
            },
            {
              linkId: LINK_2,
              itemId: ITEM_1,
              itemKey: 'WRK-1',
              title: 'Shared task',
              category: 'todo',
              relation: 'reference',
              partType: 'message',
              partId: MSG_2,
              hasOpenAccess: true,
              hasDetachAccess: true,
              createdAt: T0,
            },
          ],
          nextCursor: LINK_2,
        }),
      [`${base}&cursor=${LINK_2}`]: () => ok({ data: page2Rows, nextCursor: null }),
      [`GET /v1/work-items/${ITEM_2}`]: () => ok(detailOf(ITEM_2, 'WRK-2', { version: 2 })),
      [`DELETE /v1/work-items/${ITEM_2}/resource-links/${LINK_3}?expectedVersion=2`]: () => {
        page2Rows = [];
        return new Response(null, { status: 204 });
      },
    };

    const { requests } = mount(<RoomTimeline />, routes);

    // Same item appears on both MSG_1 and MSG_2; MSG_2 also has WRK-2.
    expect(await screen.findByRole('button', { name: 'Open WRK-2 in Work' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Open WRK-1 in Work' })).toHaveLength(2);

    const reverseCallsBefore = requests.filter((r) => r.path.startsWith('/v1/work-resource-links'));
    expect(reverseCallsBefore).toHaveLength(2);
    expect(reverseCallsBefore.every((r) => r.path.includes('includeParts=true'))).toBe(true);
    expect(reverseCallsBefore.some((r) => r.path.includes('partId='))).toBe(false);

    // Appending a new message later must NOT trigger another reverseResourceLinks request.
    await user.click(screen.getByRole('button', { name: 'Receive message' }));
    await tick(50);
    expect(screen.getByTestId(`msg-${MSG_LATE}`)).toBeTruthy();
    expect(requests.filter((r) => r.path.startsWith('/v1/work-resource-links'))).toHaveLength(2);

    // Unlinking updates that message immediately.
    await user.click(screen.getByRole('button', { name: 'Unlink WRK-2' }));
    await waitFor(() => expectAbsent(screen.queryByRole('button', { name: 'Open WRK-2 in Work' })));
  });
});
