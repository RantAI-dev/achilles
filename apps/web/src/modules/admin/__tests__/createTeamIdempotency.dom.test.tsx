// The create-team dialog carries one Idempotency-Key per opening: a retry after a lost reply
// sends the same key and replays the committed team; the fallback handle for a name that
// slugifies to nothing is snapshotted at opening so a teams refetch mid-retry cannot move it;
// a body edited after the lost reply surfaces the server's 409 message. The demo door behind
// the dialog does the replaying for real.
import { afterEach, describe, expect, it } from 'bun:test';
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import usersFixture from '../../../demo/fixtures/users.json';
import { DemoStore } from '../../../demo/store';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { DirectorySyncBridge } from '../../../store/DirectorySyncBridge';
import { resetAllStores } from '../../../store/resetRegistry';
import { expectAbsent } from '../../../test/expectAbsent';
import { CreateTeamDialog } from '../CreateTeamDialog';

const ALEX_ID = usersFixture.find((u) => u.email === 'alex@rantai.test')!.id;

interface Post {
  key: string | null;
  body: Record<string, unknown>;
}

let teamsSeen = 0;
function TeamsProbe() {
  teamsSeen = useAchilles().teams.length;
  return null;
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
      <CreateTeamDialog open={open} onOpenChange={setOpen} />
    </>
  );
}

function mount() {
  const store = new DemoStore();
  const demo = createDemoRuntime(store);
  demo.fetch.setActingUser(ALEX_ID);
  const posts: Post[] = [];
  let loseNext = false;
  const original = demo.fetch;
  demo.fetch = Object.assign(
    async (path: string, init?: RequestInit) => {
      if (path === '/v1/teams' && (init?.method ?? 'GET') === 'POST') {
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
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/admin', search: '' }}>
          <AchillesProvider
            dataSource={{
              ...seedWorkspaceDataSource,
              id: `seed-${ALEX_ID}`,
              loadInitialSnapshot: () => ({ ...seedWorkspaceDataSource.loadInitialSnapshot(), defaultUserId: ALEX_ID }),
            }}
          >
            <DirectorySyncBridge />
            <TeamsProbe />
            <Harness />
          </AchillesProvider>
        </SessionGate>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return {
    store,
    posts,
    qc,
    loseNextReply: () => {
      loseNext = true;
    },
    teamsByHandle: (handle: string) => [...store.teams.values()].filter((t) => t.handle === handle),
  };
}

afterEach(async () => {
  cleanup();
  resetAllStores();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

async function fillAndCreate(user: ReturnType<typeof userEvent.setup>, name: string): Promise<void> {
  const input = await screen.findByLabelText('Team Name');
  await user.clear(input);
  await user.type(input, name);
  await user.click(screen.getByRole('button', { name: 'Create Team' }));
}

describe('CreateTeamDialog create idempotency', () => {
  it('a retry after a lost reply sends the same key and replays one team; the next opening mints a fresh key', async () => {
    const user = userEvent.setup();
    const { posts, loseNextReply, teamsByHandle } = mount();
    loseNextReply();
    await fillAndCreate(user, 'Platform Team');
    await screen.findByRole('alert');

    await user.click(screen.getByRole('button', { name: 'Create Team' }));
    await waitFor(() => expectAbsent(screen.queryByLabelText('Team Name')));

    expect(posts).toHaveLength(2);
    expect(posts[0].key).not.toBeNull();
    expect(posts[1].key).toBe(posts[0].key);
    expect(teamsByHandle('platform-team')).toHaveLength(1);

    await user.click(await screen.findByRole('button', { name: 'Open dialog' }));
    await fillAndCreate(user, 'Second Team');
    await waitFor(() => expectAbsent(screen.queryByLabelText('Team Name')));

    expect(posts).toHaveLength(3);
    expect(posts[2].key).not.toBe(posts[0].key);
    expect(teamsByHandle('second-team')).toHaveLength(1);
  });

  it('editing the name after a lost reply surfaces the server 409 message', async () => {
    const user = userEvent.setup();
    const { posts, loseNextReply, teamsByHandle } = mount();
    loseNextReply();
    await fillAndCreate(user, 'Original Team');
    await screen.findByRole('alert');

    await fillAndCreate(user, 'Edited Team');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Idempotency-Key was already used for a different request.');
    expect(posts[1].key).toBe(posts[0].key);
    expect(teamsByHandle('edited-team')).toHaveLength(0);
    expect(teamsByHandle('original-team')).toHaveLength(1);
  });

  it('the fallback handle stays put when a teams refetch lands between a lost reply and its retry', async () => {
    const user = userEvent.setup();
    const { posts, qc, loseNextReply, teamsByHandle } = mount();
    // Let the directory bridge settle, so the opening snapshot is the settled count.
    await screen.findByLabelText('Team Name');
    await waitFor(() => expect(teamsSeen).toBeGreaterThan(0));
    const settledCount = teamsSeen;

    loseNextReply();
    await fillAndCreate(user, '会議チーム');
    await screen.findByRole('alert');
    expect(posts).toHaveLength(1);
    expect(String(posts[0].body.handle)).toMatch(/^team-\d+$/);

    // The teams query refetches (the lost-reply team is in the store now), the bridge merges
    // it into context, and the dialog's context team count grows before the retry.
    await act(async () => {
      await qc.invalidateQueries();
    });
    await waitFor(() => expect(teamsSeen).toBeGreaterThan(settledCount));

    await user.click(screen.getByRole('button', { name: 'Create Team' }));
    await waitFor(() => expectAbsent(screen.queryByLabelText('Team Name')));

    expect(posts).toHaveLength(2);
    expect(posts[1].key).toBe(posts[0].key);
    expect(posts[1].body.handle).toBe(posts[0].body.handle);
    expect(teamsByHandle(String(posts[0].body.handle))).toHaveLength(1);
  });
});
