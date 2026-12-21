import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MeetingDetail } from '../../../api/clients/meetings';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import usersFixture from '../../../demo/fixtures/users.json';
import { AchillesProvider } from '../../../store/AchillesContext';
import { expectAbsent } from '../../../test/expectAbsent';
import { AddPeopleDialog } from '../AddPeopleDialog';
import {
  ALEX_ID,
  JORDAN_ID,
  type DemoRuntime,
  createMeetingViaApi,
  dataSourceForUser,
  setupMeetingPageEnvironment,
  teardownMeetingPageEnvironment,
} from './meetingPageHarness';

const idOf = (name: string) => usersFixture.find((u) => u.name === name)!.id;

async function fetchDetail(demo: DemoRuntime, id: string): Promise<MeetingDetail> {
  demo.fetch.setActingUser(ALEX_ID);
  return (await (await demo.fetch(`/v1/meetings/${id}`)).json()) as MeetingDetail;
}

function mountDialog(demo: DemoRuntime, meeting: MeetingDetail, onOpenChange: (open: boolean) => void) {
  demo.fetch.setActingUser(ALEX_ID);
  const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/meetings', search: '' }}>
          <AchillesProvider dataSource={dataSourceForUser(ALEX_ID)}>
            <AddPeopleDialog meeting={meeting} open onOpenChange={onOpenChange} />
          </AchillesProvider>
        </SessionGate>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

/** Records the POST bodies the dialog sends, then passes every call through to the demo. */
function recordPosts(demo: DemoRuntime): { path: string; body: unknown }[] {
  const posts: { path: string; body: unknown }[] = [];
  const original = demo.fetch;
  demo.fetch = Object.assign(
    async (path: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'POST' && path.endsWith('/participants')) {
        posts.push({ path, body: JSON.parse(String(init?.body)) });
      }
      return original(path, init);
    },
    original
  ) as typeof original;
  return posts;
}

beforeEach(setupMeetingPageEnvironment);
afterEach(teardownMeetingPageEnvironment);

describe('AddPeopleDialog', () => {
  it('lists the people who are not on the meeting and hides the host and anyone already invited', async () => {
    const demo = createDemoRuntime();
    const { id } = await createMeetingViaApi(demo, ALEX_ID, { title: 'Roadmap review', kind: 'instant', participantIds: [JORDAN_ID] });
    mountDialog(demo, await fetchDetail(demo, id), () => {});

    expect(await screen.findByRole('checkbox', { name: 'Maya Patel' })).toBeTruthy();
    expectAbsent(screen.queryByRole('checkbox', { name: 'Jordan Lee' }));
    expectAbsent(screen.queryByRole('checkbox', { name: 'Alex Morgan' }));
  });

  it('narrows the list by search, and says so when nobody matches', async () => {
    const demo = createDemoRuntime();
    const { id } = await createMeetingViaApi(demo, ALEX_ID, { title: 'Roadmap review', kind: 'instant', participantIds: [] });
    mountDialog(demo, await fetchDetail(demo, id), () => {});

    await screen.findByRole('checkbox', { name: 'Maya Patel' });
    await userEvent.type(screen.getByRole('textbox', { name: 'Search people' }), 'chris');
    expect(screen.getByRole('checkbox', { name: 'Chris Walker' })).toBeTruthy();
    expectAbsent(screen.queryByRole('checkbox', { name: 'Maya Patel' }));

    await userEvent.clear(screen.getByRole('textbox', { name: 'Search people' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Search people' }), 'zzzz');
    expect(screen.getByText('No people match')).toBeTruthy();
  });

  it('sends the selected ids in one request and closes', async () => {
    const demo = createDemoRuntime();
    const { id } = await createMeetingViaApi(demo, ALEX_ID, { title: 'Roadmap review', kind: 'instant', participantIds: [] });
    const posts = recordPosts(demo);
    const onOpenChange = mock((_open: boolean) => {});
    mountDialog(demo, await fetchDetail(demo, id), onOpenChange);

    await userEvent.click(await screen.findByRole('checkbox', { name: 'Maya Patel' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Chris Walker' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add 2 people' }));

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(posts).toHaveLength(1);
    expect(posts[0].path).toBe(`/v1/meetings/${id}/participants`);
    expect(posts[0].body).toEqual({ userIds: [idOf('Maya Patel'), idOf('Chris Walker')] });
  });

  it('shows the 100-person message and keeps the dialog open when the meeting is full', async () => {
    const demo = createDemoRuntime();
    const { id } = await createMeetingViaApi(demo, ALEX_ID, { title: 'Roadmap review', kind: 'instant', participantIds: [] });
    const original = demo.fetch;
    demo.fetch = Object.assign(
      async (path: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'POST' && path.endsWith('/participants')) {
          return new Response(
            JSON.stringify({ error: { code: 'meeting_participant_limit_reached', message: 'full', requestId: 'r1' } }),
            { status: 409, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return original(path, init);
      },
      original
    ) as typeof original;
    const onOpenChange = mock((_open: boolean) => {});
    mountDialog(demo, await fetchDetail(demo, id), onOpenChange);

    await userEvent.click(await screen.findByRole('checkbox', { name: 'Maya Patel' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add 1 person' }));

    expect(await screen.findByText('A meeting holds up to 100 people.')).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });
});
