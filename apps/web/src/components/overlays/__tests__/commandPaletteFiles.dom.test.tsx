// The palette's files come from the server: typing searches there 250 ms later, the rows it
// returns are never re-filtered by cmdk, and nothing is asked while the palette is closed.
import { afterEach, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import type { ApiConfig } from '../../../api/config';
import { createAppRuntime } from '../../../api/runtime';
import { RuntimeProvider, useRuntimeActions } from '../../../api/RuntimeProvider';
import { createDemoRuntime } from '../../../demo';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import usersFixture from '../../../demo/fixtures/users.json';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { CommandPalette } from '../CommandPalette';

const API_ONLY: ApiConfig = { mode: 'api', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' };
const personaId = (email: string) => usersFixture.find((u) => u.email === email)!.id;
const Q4_LAUNCH_PROJECT_ID = 'cd2950df-214e-5dc4-9888-99cb2f27d926';
const ROADMAP_ID = 'b62e0f49-9497-5dc1-b67e-ab41b5e8633d';

type FetchFn = (path: string, init?: RequestInit) => Promise<Response>;
type Intercept = (path: string, base: FetchFn) => Promise<Response> | Response | null;

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const fail500 = () =>
  new Response(JSON.stringify({ error: { code: 'internal', message: 'Boom.', requestId: 't1' } }), {
    status: 500,
    headers: { 'content-type': 'application/json' },
  });

/** One asset row as the server returns it, for answers the fixtures cannot produce. */
function assetRow(id: string, title: string, kind = 'doc') {
  return {
    id,
    kind,
    title,
    owner: { id: personaId('alex@rantai.test'), displayName: 'Alex Morgan' },
    space: null,
    access: { canDuplicate: true, canMove: true, canRename: true, canShare: true, role: 'editor' },
    isStarred: false,
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
  };
}

const pageWith = (row: ReturnType<typeof assetRow>) => Response.json({ data: [row], nextCursor: null });

interface MountOpts {
  capabilities?: string[];
  intercept?: Intercept;
  actingUserEmail?: string;
  startOpen?: boolean;
}

/** The palette on the demo door behind an api-mode AccessProvider, requests recorded. */
function mountPalette(opts: MountOpts = {}) {
  const demo = createDemoRuntime();
  if (opts.actingUserEmail) demo.fetch.setActingUser(personaId(opts.actingUserEmail));
  const recorded: string[] = [];
  const base = demo.fetch;
  const wrapped: FetchFn = async (path, init) => {
    recorded.push(path);
    const hit = await opts.intercept?.(path, base);
    return hit ?? base(path, init);
  };
  demo.fetch = Object.assign(wrapped, { reset: base.reset, setActingUser: base.setActingUser });
  const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
  const capabilities = opts.capabilities ?? ['search', 'workspace', 'tasks'];
  const Probe = () => {
    const ctx = useAchilles();
    const { setActingUser } = useRuntimeActions();
    const { setSearchOpen } = ctx;
    useEffect(() => {
      if (opts.startOpen !== false) setSearchOpen(true);
    }, [setSearchOpen]);
    return (
      <>
        <button type="button" onClick={() => ctx.setSearchOpen(true)}>
          Open palette
        </button>
        <button type="button" onClick={() => ctx.setActiveProjectScope(Q4_LAUNCH_PROJECT_ID)}>
          Scope to Q4 Launch
        </button>
        <button type="button" onClick={() => setActingUser(personaId('taylor@northstar.test'))}>
          Become Taylor
        </button>
        <div data-testid="nav-state">{`${ctx.activeModule}/${ctx.activeAssetId ?? ''}`}</div>
        <CommandPalette />
      </>
    );
  };
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={capabilities} migrated={capabilities}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              <Probe />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  return { recorded, demo };
}

const workspaceCalls = (recorded: string[]) => recorded.filter((p) => p.includes('/v1/workspace/'));
const input = () => screen.getByPlaceholderText(/Search Agents, Docs/);
const selectedRowText = () =>
  document.querySelector('[aria-selected="true"]')?.textContent ?? '';

afterEach(async () => {
  cleanup();
  resetAllStores();
  await tick(10);
});

describe('palette files from the server', () => {
  it('a closed palette sends no Workspace request; opening shows the newest files', async () => {
    const { recorded } = mountPalette({ startOpen: false });
    await tick(150);
    expect(workspaceCalls(recorded)).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Open palette' }));
    expect(await screen.findByText('Employee handbook')).toBeTruthy();
    expect(workspaceCalls(recorded).length).toBeGreaterThan(0);
  });

  it('a server hit whose title lacks the typed word still shows', async () => {
    mountPalette({
      intercept: (path) =>
        path.includes('/v1/workspace/assets') && path.includes('view=my_drive') && path.includes('q=zeppelin')
          ? pageWith(assetRow('11111111-1111-5111-8111-111111111111', 'Plain Notes'))
          : null,
    });
    expect(await screen.findByText('Product Roadmap')).toBeTruthy();
    await userEvent.type(input(), 'zeppelin');
    expect(await screen.findByText('Plain Notes')).toBeTruthy();
  });

  it('the answer of an older search never replaces a newer one', async () => {
    const { recorded } = mountPalette({
      intercept: async (path, base) => {
        if (path.includes('/v1/workspace/assets') && path.includes('view=my_drive') && path.includes('q=alpha')) {
          await tick(700);
          return pageWith(assetRow('22222222-2222-5222-8222-222222222222', 'Alpha Result'));
        }
        if (path.includes('/v1/workspace/assets') && path.includes('view=my_drive') && path.includes('q=beta')) {
          return pageWith(assetRow('33333333-3333-5333-8333-333333333333', 'Beta Result'));
        }
        return null;
      },
    });
    expect(await screen.findByText('Product Roadmap')).toBeTruthy();
    const user = userEvent.setup();
    await user.type(input(), 'alpha');
    await waitFor(() => expect(workspaceCalls(recorded).some((p) => p.includes('q=alpha'))).toBe(true));
    await user.clear(input());
    await user.type(input(), 'beta');
    expect(await screen.findByText('Beta Result')).toBeTruthy();
    await tick(900);
    expectAbsent(screen.queryByText('Alpha Result'));
    expect(screen.getByText('Beta Result')).toBeTruthy();
  });

  it('typing reaches the server once, after it stops, with the whole word', async () => {
    const { recorded } = mountPalette();
    expect(await screen.findByText('Product Roadmap')).toBeTruthy();
    await userEvent.type(input(), 'kick');
    await waitFor(() =>
      expect(new Set(workspaceCalls(recorded).flatMap((p) => p.match(/[?&]q=([^&]*)/)?.[1] ?? []))).toEqual(
        new Set(['kick']),
      ),
    );
    const asked = workspaceCalls(recorded).flatMap((p) => p.match(/[?&]q=([^&]*)/)?.[1] ?? []);
    expect(new Set(asked)).toEqual(new Set(['kick']));
  });

  it('the rows on screen stay while a newer search runs', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { recorded } = mountPalette({
      intercept: async (path) => {
        if (path.includes('/v1/workspace/assets') && path.includes('q=zeppelin')) await held;
        return null;
      },
    });
    expect(await screen.findByText('Product Roadmap')).toBeTruthy();
    await userEvent.type(input(), 'zeppelin');
    await waitFor(() => expect(workspaceCalls(recorded).some((p) => p.includes('q=zeppelin'))).toBe(true));
    expect(screen.getByText('Product Roadmap')).toBeTruthy();
    release();
    await waitFor(() => expect(screen.queryAllByText('Product Roadmap')).toHaveLength(0));
  });

  it('a command that matches the typed words stays highlighted above the files', async () => {
    // The server finds a file for any search, so file rows are there while the words are typed.
    mountPalette({
      intercept: (path) =>
        path.includes('/v1/workspace/assets') && path.includes('view=my_drive') && path.includes('q=')
          ? pageWith(assetRow('44444444-4444-5444-8444-444444444444', 'Plain Notes'))
          : null,
    });
    expect(await screen.findByText('Product Roadmap')).toBeTruthy();
    await userEvent.type(input(), 'New');
    expect(await screen.findByText('Plain Notes')).toBeTruthy();
    await userEvent.type(input(), ' Issue');
    await waitFor(() => expect(selectedRowText()).toContain('New Issue'));
    await tick(400);
    expect(selectedRowText()).toContain('New Issue');
  });

  it('a failure shows one line in the group and the other groups keep working', async () => {
    mountPalette({
      intercept: (path) => (path.includes('/v1/workspace/assets') ? fail500() : null),
    });
    expect(await screen.findByText('Couldn’t load files.')).toBeTruthy();
    await userEvent.type(input(), 'New Issue');
    expect(await screen.findByText('New Issue')).toBeTruthy();
    expect(screen.getByText('Couldn’t load files.')).toBeTruthy();
  });

  it('a guest sees only what the server lists for them', async () => {
    mountPalette({ startOpen: false });
    await userEvent.click(screen.getByRole('button', { name: 'Become Taylor' }));
    await userEvent.click(screen.getByRole('button', { name: 'Open palette' }));
    expect(await screen.findByText('Northstar Pilot Integration Checklist')).toBeTruthy();
    expect(screen.getByText('DOC · My Drive')).toBeTruthy();
    expectAbsent(screen.queryByText('Personal Q1 Leadership Scratchpad'));
    expectAbsent(screen.queryByText('Employee handbook'));
  });

  it('a plain file kind renders in the palette without crashing', async () => {
    mountPalette({
      intercept: async (path, base) => {
        if (!path.includes('/v1/workspace/assets?') || !path.includes('view=my_drive')) return null;
        const res = await base(path);
        const page = (await res.json()) as { data: { kind: string; title: string }[]; nextCursor: string | null };
        if (page.data[0]) {
          page.data[0].kind = 'file';
          page.data[0].title = 'Plain Upload File';
        }
        return Response.json(page);
      },
    });
    expect(await screen.findByText('Plain Upload File')).toBeTruthy();
    expect(screen.getByText('FILE · My Drive')).toBeTruthy();
  });

  it('the highlighted row does not jump when files arrive, and Enter opens the highlighted file', async () => {
    mountPalette({
      intercept: async (path, base) => {
        if (path.includes('/v1/workspace/')) await tick(600);
        return base(path);
      },
    });
    const user = userEvent.setup();
    await user.click(input());
    await waitFor(() => expect(selectedRowText()).not.toBe(''));
    const before = selectedRowText();
    expect(await screen.findByText('Product Roadmap')).toBeTruthy();
    expect(selectedRowText()).toBe(before);

    for (let i = 0; i < 40 && !selectedRowText().includes('Product Roadmap'); i += 1) {
      await user.keyboard('{ArrowDown}');
    }
    expect(selectedRowText()).toContain('Product Roadmap');
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(screen.getByTestId('nav-state').textContent).toContain(ROADMAP_ID)
    );
  });

  it('"No results" shows only after the files answered', async () => {
    const { recorded } = mountPalette({
      intercept: async (path, base) => {
        if (path.includes('/v1/workspace/')) await tick(700);
        return base(path);
      },
    });
    const user = userEvent.setup();
    await user.type(input(), 'zzqqx');
    await waitFor(() => expect(workspaceCalls(recorded).some((p) => p.includes('q=zzqqx'))).toBe(true));
    expectAbsent(screen.queryByText(/No matching records/));
    expect(screen.getAllByText('Loading files…').length).toBeGreaterThan(0);
    expect(await screen.findByText(/No matching records/)).toBeTruthy();
  });

  it('project scope with tasks: only linked files, with project badges', async () => {
    mountPalette({ startOpen: false });
    await userEvent.click(screen.getByRole('button', { name: 'Scope to Q4 Launch' }));
    await userEvent.click(screen.getByRole('button', { name: 'Open palette' }));
    expect(await screen.findByText('Q4 Product Launch Plan')).toBeTruthy();
    await waitFor(() => expectAbsent(screen.queryByText('Employee handbook')));
    expect(screen.getAllByText('Q4L').length).toBeGreaterThan(0);
    expect(screen.getByText('Product Roadmap')).toBeTruthy();
  });

  it('without tasks: no scope filter and no project badges', async () => {
    mountPalette({ capabilities: ['search', 'workspace'], startOpen: false });
    await userEvent.click(screen.getByRole('button', { name: 'Scope to Q4 Launch' }));
    await userEvent.click(screen.getByRole('button', { name: 'Open palette' }));
    expect(await screen.findByText('Employee handbook')).toBeTruthy();
    await tick(200);
    expectAbsent(screen.queryByText(/more in other projects/));
    expectAbsent(screen.queryByText('Q4L'));
  });
});
