import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { AccessProvider } from '../../../../api/AccessProvider';
import type { Conversation } from '../../../../api/clients/chat';
import type { TransportRequest } from '../../../../api/http';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import {
  API_ONLY,
  ME,
  envelope,
  scriptedRuntime,
  tick,
  type Route,
} from '../../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { emptyDataSource } from '../../../../data/emptySnapshot';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import { useCalendarUiStore } from '../../../../store/calendarUiStore';
import { resetAllStores } from '../../../../store/resetRegistry';
import type { MeetingActionItem, UserProfile } from '../../../../types/achilles';
import {
  ChatMessageWorkLinks,
  ChatWorkProvider,
  useChatMessageWorkMenu,
} from '../../../chat/ChatWorkBridge';
import { MeetingNotesPanel } from '../../../meetings/MeetingNotesPanel';
import type { MeetingNotes } from '../../../meetings/state/meetingNotes';
import { detailOf, T0 } from '../../serverWork/items/__tests__/mockFixtures';

const USER_ID = ME.user.id;
const TEAMMATE_ID = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d91';
const PROJECT_ID = '0193b2c4-3333-7333-8333-333333333331';
const CONV_ID = '0193b2c4-4444-7444-8444-444444444401';
const MSG_ID = '0193b2c4-4444-7444-8444-444444444402';
const MTG_ID = '0193b2c4-5555-7555-8555-555555555501';
const ACT_ID = '0193b2c4-5555-7555-8555-555555555502';
const CREATED_ID = '0193b2c4-6666-7666-8666-666666666601';
const EXISTING_ID = '0193b2c4-6666-7666-8666-666666666602';
const REF_ITEM_ID = '0193b2c4-6666-7666-8666-666666666603';
const ORIGIN_ITEM_ID = '0193b2c4-6666-7666-8666-666666666604';
const LINK_ITEM_ID = '0193b2c4-6666-7666-8666-666666666605';
const REF_LINK_ID = '0193b2c4-7777-7777-8777-777777777701';

const MIGRATED = ['tasks', 'chat', 'meetings', 'contacts'];
const CAPABILITIES = ['tasks', 'chat', 'meetings', 'contacts'];

const PROJECT = {
  id: PROJECT_ID,
  key: 'SRV',
  name: 'Server Launch',
  description: 'Project loaded from the API.',
  color: '#2563eb',
  visibility: 'company',
  leadId: USER_ID,
  memberIds: [USER_ID, TEAMMATE_ID],
  state: 'active',
  version: 1,
  ownerTeamId: null,
  targetOn: null,
  baselineTargetOn: null,
  budgetAccess: null,
};

const DIRECTORY = [
  {
    id: USER_ID,
    displayName: 'Ada Lovelace',
    email: ME.user.email,
    role: 'owner',
    jobTitle: 'Product lead',
    teamIds: [],
  },
  {
    id: TEAMMATE_ID,
    displayName: 'Jordan Member',
    email: 'jordan@rantai.test',
    role: 'member',
    jobTitle: 'Engineer',
    teamIds: [],
  },
];

function ok(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r-test' },
  });
}

function page<T>(data: T[]) {
  return ok({ data, nextCursor: null });
}

function profile(id: string, name: string): UserProfile {
  return {
    id,
    name,
    initials: name.slice(0, 2).toUpperCase(),
    role: '',
    orgRole: 'member',
    departmentId: '',
    departmentName: '',
    email: `${id}@test.local`,
    timezone: 'UTC',
    workingHours: '',
    status: 'available',
    avatarColor: '#64748b',
  };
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

function mountApi(ui: ReactNode, routes: Record<string, Route>) {
  const scripted = scriptedRuntime(routes, { migrated: MIGRATED });
  scripted.runtime.setCapabilities(CAPABILITIES);
  const requests = instrument(scripted.runtime);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider runtime={scripted.runtime}>
        <AccessProvider config={API_ONLY} capabilities={CAPABILITIES} migrated={MIGRATED}>
          <AchillesProvider dataSource={emptyDataSource(ME)}>
            <TooltipProvider>
              {ui}
              <Probe />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  return { ...view, scripted, requests, queryClient };
}

const CONVERSATION = {
  id: CONV_ID,
  kind: 'channel',
  name: 'Product Team',
} as unknown as Conversation;

function ChatBridgeHost() {
  const menu = useChatMessageWorkMenu(MSG_ID);
  return (
    <div>
      <button type="button" onClick={() => menu?.onCreate?.()}>
        Message create work
      </button>
      <button type="button" onClick={() => menu?.onLink?.()}>
        Message link work
      </button>
      <ChatMessageWorkLinks messageId={MSG_ID} conversationId={CONV_ID} />
    </div>
  );
}

function renderChat(routes: Record<string, Route>) {
  return mountApi(
    <ChatWorkProvider conversation={CONVERSATION}>
      <ChatBridgeHost />
    </ChatWorkProvider>,
    routes
  );
}

const CHAT_BACKLINKS_PATH =
  `GET /v1/work-resource-links?sourceModule=chat&resourceType=channel` +
  `&resourceId=${CONV_ID}&includeParts=true&limit=100`;
const MEETING_BACKLINKS_PATH =
  `GET /v1/work-resource-links?sourceModule=meetings&resourceType=meeting` +
  `&resourceId=${MTG_ID}&partType=action_item&partId=${ACT_ID}`;

function chatBacklinkRow(overrides: Record<string, unknown>) {
  return {
    linkId: REF_LINK_ID,
    itemId: REF_ITEM_ID,
    itemKey: 'WRK-2',
    title: 'Existing linked work',
    category: 'todo',
    relation: 'reference',
    partType: 'message',
    partId: MSG_ID,
    hasOpenAccess: true,
    hasDetachAccess: true,
    createdAt: T0,
    ...overrides,
  };
}

function meetingNotes(action: MeetingActionItem, projectId?: string): MeetingNotes {
  return {
    transcript: [],
    executiveSummary: 'Summary',
    keyDecisions: [],
    actionItems: [action],
    projectId,
  };
}

function renderMeeting(
  routes: Record<string, Route>,
  notes: MeetingNotes,
  action: MeetingActionItem
) {
  const users = new Map([
    [USER_ID, profile(USER_ID, 'Ada Lovelace')],
    [TEAMMATE_ID, profile(TEAMMATE_ID, 'Jordan Member')],
  ]);
  return mountApi(
    <MeetingNotesPanel
      meetingId={MTG_ID}
      meetingTitle="Launch sync"
      isIdle={false}
      notes={notes}
      isGuest={false}
      getUserById={(id) => users.get(id) ?? profile(id, action.assigneeId === id ? 'Jordan Member' : 'Teammate')}
    />,
    routes
  );
}

beforeEach(() => {
  resetAllStores();
  latestApp = null;
  window.history.replaceState(null, '', '/chat');
});

afterEach(() => cleanup());

describe('Chat message Work API bridge', () => {
  it('captures once with stable captureId and idempotency, explicit No project and part IDs, then opens canonical Work navigation', async () => {
    const user = userEvent.setup();
    let attempts = 0;
    let linked = false;
    const routes: Record<string, Route> = {
      'GET /v1/projects?limit=100': () => page([PROJECT]),
      'GET /v1/contacts/directory?limit=200': () => page(DIRECTORY),
      [CHAT_BACKLINKS_PATH]: () => page(linked ? [chatBacklinkRow({ relation: 'origin', itemId: CREATED_ID, itemKey: 'WRK-9', title: 'Publish launch note', hasDetachAccess: false })] : []),
      'POST /v1/work-captures': () => {
        attempts += 1;
        if (attempts === 1) {
          return envelope(503, 'unavailable', { message: 'Work is busy. Try again.' });
        }
        linked = true;
        return ok(
          {
            targetKind: 'work_item',
            targetId: CREATED_ID,
            key: 'WRK-9',
            title: 'Publish launch note',
            version: 1,
          },
          201
        );
      },
    };
    const { requests } = renderChat(routes);

    await user.click(await screen.findByRole('button', { name: 'Message create work' }));
    const dialog = await screen.findByRole('dialog');
    const titleInput = await within(dialog).findByLabelText('Title');
    const projectSelect = within(dialog).getByLabelText('Project') as HTMLSelectElement;
    const assigneeSelect = within(dialog).getByLabelText('Assignee') as HTMLSelectElement;
    expect(projectSelect.value).toBe('');
    expect(Array.from(projectSelect.options).map((option) => option.textContent)).toEqual([
      'No project',
      'Server Launch (SRV)',
    ]);
    expect(Array.from(assigneeSelect.options).map((option) => option.textContent)).toContain(
      'Jordan Member'
    );
    await user.type(titleInput, 'Publish launch note');
    await user.click(within(dialog).getByRole('button', { name: 'Create work' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('Work is busy. Try again.');
    expect((within(dialog).getByLabelText('Title') as HTMLInputElement).value).toBe(
      'Publish launch note'
    );

    await user.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));

    const captures = requests.filter(
      (request) => request.method === 'POST' && request.path === '/v1/work-captures'
    );
    expect(captures).toHaveLength(2);
    const firstBody = captures[0]!.body as Record<string, unknown>;
    const secondBody = captures[1]!.body as Record<string, unknown>;
    const firstDraft = firstBody.draft as Record<string, unknown>;
    expect(firstBody.captureId).toBeTruthy();
    expect(firstBody.captureId).toBe(secondBody.captureId);
    expect(captures[0]!.headers?.['Idempotency-Key']).toBeTruthy();
    expect(captures[0]!.headers?.['Idempotency-Key']).toBe(
      captures[1]!.headers?.['Idempotency-Key']
    );
    expect(firstBody.source).toEqual({
      sourceModule: 'chat',
      resourceType: 'channel',
      resourceId: CONV_ID,
      partType: 'message',
      partId: MSG_ID,
      revisionId: null,
    });
    expect(firstDraft).toMatchObject({
      title: 'Publish launch note',
      typeKey: 'task',
      projectId: null,
      teamId: null,
      parentId: null,
      assigneeId: USER_ID,
      priority: 'medium',
      startOn: null,
      dueOn: null,
      productIds: [],
      featureIds: [],
      fieldValues: {},
    });
    expect('projectId' in firstDraft).toBe(true);
    expect('description' in firstDraft).toBe(false);
    expect(JSON.stringify(firstDraft)).not.toContain('Morning team');
    expect(
      requests
        .filter((request) => request.method !== 'GET')
        .every((request) => request.path.startsWith('/v1/work-'))
    ).toBe(true);

    const open = await screen.findByRole('button', { name: 'Open WRK-9 in Work' });
    await user.click(open);
    await waitFor(() => expect(window.location.pathname).toBe('/tasks'));
    expect(new URLSearchParams(window.location.search).get('item')).toBe(CREATED_ID);
    expect(latestApp!.activeModule).toBe('tasks');
    expect(latestApp!.tasks).toHaveLength(0);
  }, 20000);

  it('lists only visible links, unlinks authorized references without deleting sources or origin links, and links existing work with part IDs', async () => {
    const user = userEvent.setup();
    let rows = [
      chatBacklinkRow({
        relation: 'origin',
        linkId: 'link-origin',
        itemId: ORIGIN_ITEM_ID,
        itemKey: 'WRK-1',
        title: 'Origin work',
        hasDetachAccess: false,
      }),
      chatBacklinkRow({}),
    ];
    const routes: Record<string, Route> = {
      [CHAT_BACKLINKS_PATH]: () => page(rows),
      'GET /v1/work-items?limit=100': () =>
        page([
          {
            id: LINK_ITEM_ID,
            key: 'WRK-5',
            title: 'Link target',
            typeKey: 'task',
            category: 'todo',
            priority: 'medium',
            projectId: null,
            teamId: null,
            parentId: null,
            assigneeId: USER_ID,
            reporterId: USER_ID,
            startOn: null,
            dueOn: null,
            publishOn: null,
            publishedAt: null,
            labels: [],
            isArchived: false,
            isBlocked: false,
            hasRestrictedBlockers: false,
            childDoneCount: 0,
            childTotalCount: 0,
            version: 2,
            createdAt: T0,
            updatedAt: T0,
          },
        ]),
      [`GET /v1/work-items/${LINK_ITEM_ID}`]: () =>
        ok(detailOf(LINK_ITEM_ID, 'WRK-5', { title: 'Link target', version: 2, projectId: null, teamId: null })),
      [`POST /v1/work-items/${LINK_ITEM_ID}/resource-links`]: () => {
        rows = [
          ...rows,
          chatBacklinkRow({
            linkId: 'link-new',
            itemId: LINK_ITEM_ID,
            itemKey: 'WRK-5',
            title: 'Link target',
          }),
        ];
        return ok(
          {
            id: 'link-new',
            linkId: 'link-new',
            itemId: LINK_ITEM_ID,
            relation: 'reference',
            source: {
              sourceModule: 'chat',
              resourceType: 'channel',
              resourceId: CONV_ID,
              partType: 'message',
              partId: MSG_ID,
              revisionId: null,
            },
            title: 'Product Team',
            restricted: false,
            hasOpenAccess: true,
            hasDetachAccess: true,
            capabilities: { hasOpenAccess: true, hasDetachAccess: true },
            itemVersion: 3,
            createdAt: T0,
          },
          201
        );
      },
      [`GET /v1/work-items/${REF_ITEM_ID}`]: () =>
        ok(detailOf(REF_ITEM_ID, 'WRK-2', { title: 'Existing linked work', version: 3 })),
      [`DELETE /v1/work-items/${REF_ITEM_ID}/resource-links/${REF_LINK_ID}?expectedVersion=3`]:
        () => {
          rows = rows.filter((row) => row.linkId !== REF_LINK_ID);
          return new Response(null, { status: 204 });
        },
    };
    const { requests } = renderChat(routes);

    expect(await screen.findByRole('button', { name: 'Open WRK-1 in Work' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Open WRK-2 in Work' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Unlink WRK-1' }));
    await user.click(screen.getByRole('button', { name: 'Unlink WRK-2' }));
    await waitFor(() =>
      expectAbsent(screen.queryByRole('button', { name: 'Open WRK-2 in Work' }))
    );
    expect(screen.getByRole('button', { name: 'Open WRK-1 in Work' })).toBeTruthy();
    const remove = requests.find((request) => request.method === 'DELETE');
    expect(remove?.path).toBe(
      `/v1/work-items/${REF_ITEM_ID}/resource-links/${REF_LINK_ID}?expectedVersion=3`
    );

    await user.click(screen.getByRole('button', { name: 'Message link work' }));
    const dialog = await screen.findByRole('dialog');
    const radio = await within(dialog).findByRole('radio', { name: /WRK-5/ });
    await user.click(radio);
    await user.click(within(dialog).getByRole('button', { name: 'Link work' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    expect(await screen.findByRole('button', { name: 'Open WRK-5 in Work' })).toBeTruthy();

    const attach = requests.find(
      (request) =>
        request.method === 'POST' &&
        request.path === `/v1/work-items/${LINK_ITEM_ID}/resource-links`
    );
    expect(attach?.headers?.['Idempotency-Key']).toBeTruthy();
    expect(attach?.body).toEqual({
      expectedVersion: 2,
      source: {
        sourceModule: 'chat',
        resourceType: 'channel',
        resourceId: CONV_ID,
        partType: 'message',
        partId: MSG_ID,
        revisionId: null,
      },
    });
    expect(
      requests
        .filter((request) => request.method !== 'GET')
        .every((request) => request.path.startsWith('/v1/work-'))
    ).toBe(true);
  }, 20000);
});

describe('Meetings action item Work API bridge', () => {
  it('pushes an action directly with the validated project, PIC, due and action part, then dedupes the pushed button', async () => {
    const user = userEvent.setup();
    const action: MeetingActionItem = {
      id: ACT_ID,
      title: 'Send launch recap',
      assigneeId: TEAMMATE_ID,
      dueDate: '2026-12-04',
    };
    let rows: unknown[] = [];
    const routes: Record<string, Route> = {
      'GET /v1/projects?limit=100': () => page([PROJECT]),
      'GET /v1/contacts/directory?limit=200': () => page(DIRECTORY),
      [MEETING_BACKLINKS_PATH]: () => page(rows),
      'POST /v1/work-captures': () => {
        rows = [
          {
            linkId: 'link-origin-meeting',
            itemId: CREATED_ID,
            itemKey: 'WRK-12',
            title: 'Send launch recap',
            category: 'todo',
            relation: 'origin',
            hasOpenAccess: true,
            hasDetachAccess: false,
            createdAt: T0,
          },
        ];
        return ok(
          {
            targetKind: 'work_item',
            targetId: CREATED_ID,
            key: 'WRK-12',
            title: 'Send launch recap',
            version: 1,
          },
          201
        );
      },
    };
    const { requests } = renderMeeting(routes, meetingNotes(action, PROJECT_ID), action);
    expect(await screen.findByText('Send launch recap')).toBeTruthy();
    await user.click(await screen.findByRole('button', { name: 'Push to Tasks' }));
    await waitFor(() =>
      expect(requests.some((request) => request.path === '/v1/work-captures')).toBe(true)
    );
    expect(await screen.findByRole('button', { name: 'Open WRK-12 in Work' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Pushed to Tasks' })).toBeTruthy();

    const captures = requests.filter(
      (request) => request.method === 'POST' && request.path === '/v1/work-captures'
    );
    expect(captures).toHaveLength(1);
    const body = captures[0]!.body as Record<string, unknown>;
    const draft = body.draft as Record<string, unknown>;
    expect(captures[0]!.headers?.['Idempotency-Key']).toBeTruthy();
    expect(body.captureId).toBeTruthy();
    expect(body.source).toEqual({
      sourceModule: 'meetings',
      resourceType: 'meeting',
      resourceId: MTG_ID,
      partType: 'action_item',
      partId: ACT_ID,
      revisionId: null,
    });
    expect(draft).toMatchObject({
      title: 'Send launch recap',
      typeKey: 'task',
      projectId: PROJECT_ID,
      assigneeId: TEAMMATE_ID,
      dueOn: '2026-12-04',
    });
    expect('description' in draft).toBe(false);
    expect(JSON.stringify(draft)).not.toContain('Summary');

    await user.click(screen.getByRole('button', { name: 'Pushed to Tasks' }));
    await tick(50);
    expect(
      requests.filter(
        (request) => request.method === 'POST' && request.path === '/v1/work-captures'
      )
    ).toHaveLength(1);
  }, 20000);

  it('opts into No project by default and accepts a server dedupe response for the same meeting action', async () => {
    const user = userEvent.setup();
    const action: MeetingActionItem = {
      id: ACT_ID,
      title: 'Follow up with pilot',
      assigneeId: TEAMMATE_ID,
      dueDate: '2026-12-05',
    };
    let linked = false;
    const routes: Record<string, Route> = {
      'GET /v1/projects?limit=100': () => page([PROJECT]),
      'GET /v1/contacts/directory?limit=200': () => page(DIRECTORY),
      [MEETING_BACKLINKS_PATH]: () =>
        page(
          linked
            ? [
                {
                  linkId: 'link-existing-action',
                  itemId: EXISTING_ID,
                  itemKey: 'WRK-7',
                  title: 'Existing work',
                  category: 'todo',
                  relation: 'origin',
                  hasOpenAccess: true,
                  hasDetachAccess: false,
                  createdAt: T0,
                },
              ]
            : []
        ),
      'POST /v1/work-captures': () => {
        linked = true;
        return ok(
          {
            targetKind: 'work_item',
            targetId: EXISTING_ID,
            key: 'WRK-7',
            title: 'Existing work',
            version: 1,
          },
          200
        );
      },
    };
    const { requests } = renderMeeting(routes, meetingNotes(action), action);
    await user.click(await screen.findByRole('button', { name: 'Create work' }));
    const dialog = await screen.findByRole('dialog');
    const titleInput = await within(dialog).findByLabelText('Title');
    const projectSelect = within(dialog).getByLabelText('Project') as HTMLSelectElement;
    const assigneeSelect = within(dialog).getByLabelText('Assignee') as HTMLSelectElement;
    expect(projectSelect.value).toBe('');
    expect((titleInput as HTMLInputElement).value).toBe('Follow up with pilot');
    expect(assigneeSelect.value).toBe(TEAMMATE_ID);
    await user.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    expect(await screen.findByRole('button', { name: 'Open WRK-7 in Work' })).toBeTruthy();

    const capture = requests.find(
      (request) => request.method === 'POST' && request.path === '/v1/work-captures'
    );
    const body = capture?.body as { source: unknown; draft: Record<string, unknown> };
    expect(body.draft.projectId).toBeNull();
    expect('projectId' in body.draft).toBe(true);
    expect(body.draft).toMatchObject({
      title: 'Follow up with pilot',
      assigneeId: TEAMMATE_ID,
      dueOn: '2026-12-05',
    });
    expect(body.source).toEqual({
      sourceModule: 'meetings',
      resourceType: 'meeting',
      resourceId: MTG_ID,
      partType: 'action_item',
      partId: ACT_ID,
      revisionId: null,
    });
  }, 20000);

  it('formats meeting action due dates against the workspace zone day in server mode', async () => {
    // 2027-03-15T01:30Z is Mar 15 in UTC, still Mar 14 in Los Angeles (PDT).
    setSystemTime(new Date('2027-03-15T01:30:00.000Z'));
    try {
      const todayAction: MeetingActionItem = {
        id: 'act-zone-today',
        title: 'Zone today follow-up',
        assigneeId: TEAMMATE_ID,
        dueDate: '2027-03-14',
      };
      const demoDayAction: MeetingActionItem = {
        id: 'act-old-demo-day',
        title: 'Old demo day follow-up',
        assigneeId: TEAMMATE_ID,
        dueDate: '2026-12-01',
      };
      const routes: Record<string, Route> = {
        'GET /v1/projects?limit=100': () => page([PROJECT]),
        'GET /v1/contacts/directory?limit=200': () => page(DIRECTORY),
        'GET /v1/work-resources?sourceModule=meetings&resourceType=meeting&resourceId=0193b2c4-5555-7555-8555-555555555501&partType=action_item&partId=act-zone-today&limit=50':
          () => page([]),
        'GET /v1/work-resources?sourceModule=meetings&resourceType=meeting&resourceId=0193b2c4-5555-7555-8555-555555555501&partType=action_item&partId=act-old-demo-day&limit=50':
          () => page([]),
      };
      const notes: MeetingNotes = {
        transcript: [],
        executiveSummary: 'Summary',
        keyDecisions: [],
        actionItems: [todayAction, demoDayAction],
      };
      renderMeeting(routes, notes, todayAction);
      await act(async () => {
        await tick(20);
      });
      act(() => useCalendarUiStore.setState({ primaryTimezone: 'PST (GMT-8)' }));
      const todayCard = (await screen.findByText('Zone today follow-up')).closest('[data-meeting-action-id]') as HTMLElement;
      const oldCard = (await screen.findByText('Old demo day follow-up')).closest('[data-meeting-action-id]') as HTMLElement;
      expect(await within(todayCard).findByText('Today')).toBeTruthy();
      expect(within(oldCard).getByText('Dec 1, 2026')).toBeTruthy();
    } finally {
      setSystemTime();
    }
  });
});
