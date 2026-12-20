// The new-meeting dialog's calendar event carries one Idempotency-Key per opening: a retry
// after a lost reply sends the same key (and the same instant day, snapshotted at the first
// submit) and replays the committed event; a title edited after the lost reply surfaces the
// server's 409 message in the toast instead of a generic one. The demo door behind the dialog
// does the replaying for real.
import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'sonner';
import { AccessProvider } from '../../../api/AccessProvider';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import usersFixture from '../../../demo/fixtures/users.json';
import { DemoStore } from '../../../demo/store';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { expectAbsent } from '../../../test/expectAbsent';
import { NewMeetingDialog } from '../NewMeetingDialog';

const ALEX_ID = usersFixture.find((u) => u.email === 'alex@rantai.test')!.id;

interface Post {
  key: string | null;
  body: Record<string, unknown>;
}

function Harness() {
  const [open, setOpen] = useState(true);
  return (
    <>
      {!open && (
        <button type="button" onClick={() => setOpen(true)}>
          Open dialog
        </button>
      )}
      <NewMeetingDialog open={open} onOpenChange={setOpen} />
    </>
  );
}

function mount(opts?: { unlinked?: boolean }) {
  const store = new DemoStore();
  const demo = createDemoRuntime(store);
  demo.fetch.setActingUser(ALEX_ID);
  const posts: Post[] = [];
  const meetingPosts: Post[] = [];
  let loseNext = false;
  const original = demo.fetch;
  demo.fetch = Object.assign(
    async (path: string, init?: RequestInit) => {
      if (path === '/v1/meetings' && (init?.method ?? 'GET') === 'POST') {
        meetingPosts.push({
          key: new Headers(init?.headers).get('idempotency-key'),
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
      }
      if (path === '/v1/calendar/events' && (init?.method ?? 'GET') === 'POST') {
        posts.push({
          key: new Headers(init?.headers).get('idempotency-key'),
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        if (loseNext) {
          loseNext = false;
          await original(path, init);
          throw new TypeError('network lost');
        }
      }
      return original(path, init);
    },
    original,
  ) as typeof original;
  const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/meetings', search: '' }}>
          <AchillesProvider
            dataSource={{
              ...seedWorkspaceDataSource,
              id: `seed-${ALEX_ID}`,
              loadInitialSnapshot: () => ({ ...seedWorkspaceDataSource.loadInitialSnapshot(), defaultUserId: ALEX_ID }),
            }}
          >
            {opts?.unlinked ? (
              <AccessProvider config={{ mode: 'api', hybrid: true }} capabilities={['meetings']} migrated={['meetings']}>
                <Harness />
              </AccessProvider>
            ) : (
              <Harness />
            )}
          </AchillesProvider>
          <Toaster />
        </SessionGate>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return {
    store,
    posts,
    loseNextReply: () => {
      loseNext = true;
    },
    meetingPosts,
    eventsTitled: (title: string) => [...store.calendar.events.values()].filter((e) => e.title === title),
    meetingsTitled: (title: string) => [...store.meetings.meetings.values()].filter((m) => m.title === title),
  };
}

afterEach(async () => {
  cleanup();
  setSystemTime();
  resetAllStores();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

/** Opens the dialog on a pinned UTC zone, types the title and turns Add to Calendar on. */
async function prepare(user: ReturnType<typeof userEvent.setup>, title: string): Promise<void> {
  await screen.findByLabelText('Meeting Title');
  act(() => useCalendarUiStore.setState({ primaryTimezone: 'UTC (GMT+0)' }));
  await user.type(screen.getByLabelText('Meeting Title'), title);
  await user.click(screen.getByLabelText('Add to Calendar (Work Week)'));
}

describe('NewMeetingDialog calendar-event idempotency', () => {
  it('a retry after a lost reply sends the same key and replays one event; the next opening mints a fresh key', async () => {
    const user = userEvent.setup();
    const { posts, loseNextReply, eventsTitled } = mount();
    await prepare(user, 'Linked sync');
    loseNextReply();
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));
    await screen.findByText(/temporarily unavailable/);

    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));
    await waitFor(() => expectAbsent(screen.queryByLabelText('Meeting Title')));

    expect(posts).toHaveLength(2);
    expect(posts[0].key).not.toBeNull();
    expect(posts[1].key).toBe(posts[0].key);
    expect(eventsTitled('Linked sync')).toHaveLength(1);

    await user.click(await screen.findByRole('button', { name: 'Open dialog' }));
    await prepare(user, 'Second linked sync');
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));
    await waitFor(() => expectAbsent(screen.queryByLabelText('Meeting Title')));

    expect(posts).toHaveLength(3);
    expect(posts[2].key).not.toBe(posts[0].key);
    expect(eventsTitled('Second linked sync')).toHaveLength(1);
  });

  it('editing the title after a lost reply surfaces the server 409 message', async () => {
    const user = userEvent.setup();
    const { posts, loseNextReply, eventsTitled } = mount();
    await prepare(user, 'Original meeting');
    loseNextReply();
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));
    await screen.findByText(/temporarily unavailable/);

    const title = screen.getByLabelText('Meeting Title');
    await user.clear(title);
    await user.type(title, 'Edited meeting');
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));

    expect(await screen.findByText(/Idempotency-Key was already used for a different request\./)).toBeTruthy();
    expect(posts[1].key).toBe(posts[0].key);
    expect(eventsTitled('Edited meeting')).toHaveLength(0);
    expect(eventsTitled('Original meeting')).toHaveLength(1);
  });

  it('a midnight roll between a lost reply and its retry keeps the snapshotted instant day', async () => {
    setSystemTime(new Date('2026-12-12T23:59:30.000Z'));
    const user = userEvent.setup();
    const { posts, loseNextReply, eventsTitled } = mount();
    await prepare(user, 'Midnight meeting');
    loseNextReply();
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));
    await screen.findByText(/temporarily unavailable/);
    expect(String(posts[0].body.startLocal).startsWith('2026-12-12')).toBe(true);

    setSystemTime(new Date('2026-12-13T00:00:30.000Z'));
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));
    await waitFor(() => expectAbsent(screen.queryByLabelText('Meeting Title')));

    expect(posts).toHaveLength(2);
    expect(posts[1].key).toBe(posts[0].key);
    expect(posts[1].body.startLocal).toBe(posts[0].body.startLocal);
    expect(eventsTitled('Midnight meeting')).toHaveLength(1);
  });

  it('the unlinked flow stays open after a lost calendar reply and retries only the event with the same key', async () => {
    const user = userEvent.setup();
    const { posts, meetingPosts, loseNextReply, eventsTitled, meetingsTitled } = mount({ unlinked: true });
    await prepare(user, 'Unlinked sync');
    loseNextReply();
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));

    // The meeting exists, the event committed but its reply was lost: the dialog must stay
    // open so the retry can replay the event instead of recreating both from scratch.
    expect(await screen.findByText(/again/i)).toBeTruthy();
    expect(screen.getByLabelText('Meeting Title')).toBeTruthy();
    expect(meetingPosts).toHaveLength(1);
    expect(meetingsTitled('Unlinked sync')).toHaveLength(1);
    expect(eventsTitled('Unlinked sync')).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));
    await waitFor(() => expectAbsent(screen.queryByLabelText('Meeting Title')));

    expect(meetingPosts).toHaveLength(1);
    expect(meetingsTitled('Unlinked sync')).toHaveLength(1);
    expect(posts).toHaveLength(2);
    expect(posts[0].key).not.toBeNull();
    expect(posts[1].key).toBe(posts[0].key);
    expect(eventsTitled('Unlinked sync')).toHaveLength(1);
  });

  it('disabling Add to Calendar after an unlinked lost calendar reply closes without creating a second meeting', async () => {
    const user = userEvent.setup();
    const { posts, meetingPosts, loseNextReply, meetingsTitled } = mount({ unlinked: true });
    await prepare(user, 'Unlinked toggle off');
    loseNextReply();
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));

    expect(await screen.findByText(/again/i)).toBeTruthy();
    expect(meetingPosts).toHaveLength(1);

    await user.click(screen.getByRole('switch', { name: /add to calendar/i }));
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));
    await waitFor(() => expectAbsent(screen.queryByLabelText('Meeting Title')));

    expect(meetingPosts).toHaveLength(1);
    expect(meetingsTitled('Unlinked toggle off')).toHaveLength(1);
    expect(posts).toHaveLength(1);
  });

  it('changing Instant to Scheduled after an unlinked lost calendar reply surfaces the 409 message instead of retrying forever', async () => {
    const user = userEvent.setup();
    const { posts, meetingPosts, loseNextReply, eventsTitled } = mount({ unlinked: true });
    await prepare(user, 'Unlinked conflict');
    loseNextReply();
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));

    expect(await screen.findByText(/again/i)).toBeTruthy();
    expect(meetingPosts).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: /scheduled/i }));
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));

    expect(await screen.findByText(/Idempotency-Key was already used for a different request\./)).toBeTruthy();
    expect(meetingPosts).toHaveLength(1);
    expect(posts).toHaveLength(2);
    expect(posts[1].key).toBe(posts[0].key);
    expect(eventsTitled('Unlinked conflict')).toHaveLength(1);
  });
});
