// Home's files read the server through the Recent merge: the widget asks only while it is on
// screen, the rail's Files tab only while it is active, and no door answers from seed data.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import type { ApiConfig } from '../../../api/config';
import { createAppRuntime } from '../../../api/runtime';
import { RuntimeProvider, useRuntimeActions } from '../../../api/RuntimeProvider';
import { createDemoRuntime } from '../../../demo';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import usersFixture from '../../../demo/fixtures/users.json';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { expectAbsent } from '../../../test/expectAbsent';
import { HomeFilesCard } from '../HomeFilesCard';
import { HomeModule } from '../HomeModule';
import { HomeRailFiles } from '../HomeRailFiles';

const personaId = (email: string) => usersFixture.find((u) => u.email === email)!.id;
const ALEX_ID = personaId('alex@rantai.test');
const JORDAN_ID = personaId('jordan@rantai.test');
const Q4_LAUNCH_PROJECT_ID = 'cd2950df-214e-5dc4-9888-99cb2f27d926';
const ROADMAP_ID = 'b62e0f49-9497-5dc1-b67e-ab41b5e8633d';
const API_ONLY: ApiConfig = { mode: 'api', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' };

type FetchFn = (path: string, init?: RequestInit) => Promise<Response>;
type Intercept = (path: string, base: FetchFn) => Promise<Response> | Response | null;

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const fail500 = () =>
  new Response(JSON.stringify({ error: { code: 'internal', message: 'Boom.', requestId: 't1' } }), {
    status: 500,
    headers: { 'content-type': 'application/json' },
  });

interface Setup {
  recorded: string[];
  demo: ReturnType<typeof createDemoRuntime>;
  createAsset: (kind: string, title: string) => Promise<void>;
  renameAsset: (id: string, title: string) => Promise<void>;
}

type AccessOpts = { config: ApiConfig; capabilities: string[]; migrated: string[] };
const DEMO_ACCESS: AccessOpts = { config: { mode: 'demo', hybrid: false }, capabilities: [], migrated: [] };

/** A fresh demo door whose fetch is recorded and, where a test needs it, intercepted. */
function demoSetup(intercept?: Intercept): Setup {
  const demo = createDemoRuntime();
  const recorded: string[] = [];
  const base = demo.fetch;
  const wrapped: FetchFn = async (path, init) => {
    recorded.push(path);
    const hit = await intercept?.(path, base);
    return hit ?? base(path, init);
  };
  demo.fetch = Object.assign(wrapped, { reset: base.reset, setActingUser: base.setActingUser });
  const call = async (path: string, init: RequestInit) => {
    const res = await base(path, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string> | undefined) },
    });
    if (res.status >= 300) throw new Error(`${init.method} ${path} answered ${res.status}`);
  };
  return {
    recorded,
    demo,
    createAsset: (kind, title) =>
      call('/v1/workspace/assets', { method: 'POST', body: JSON.stringify({ kind, title, spaceId: null }) }),
    renameAsset: (id, title) =>
      call(`/v1/workspace/assets/${id}`, { method: 'PATCH', body: JSON.stringify({ title }) }),
  };
}

function renderOnDemo(setup: Setup, node: ReactNode, access: AccessOpts = DEMO_ACCESS) {
  const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, setup.demo);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={access.config} capabilities={access.capabilities} migrated={access.migrated}>
          {node}
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

function mount(
  node: ReactNode,
  opts: { intercept?: Intercept; access?: AccessOpts } = {}
): Setup {
  const setup = demoSetup(opts.intercept);
  renderOnDemo(setup, node, opts.access);
  return setup;
}

const workspaceCalls = (recorded: string[]) => recorded.filter((p) => p.includes('/v1/workspace/'));

function SwitchToJordan() {
  const { setActingUser } = useRuntimeActions();
  return (
    <button type="button" onClick={() => setActingUser(JORDAN_ID)}>
      Switch to Jordan
    </button>
  );
}

afterEach(async () => {
  cleanup();
  window.localStorage.removeItem(`achilles.home.layout.v1.${ALEX_ID}`);
  resetAllStores();
  await tick(10);
});

describe('Home recent files from the server', () => {
  it('shows a file created on the server newest first, under its server title', async () => {
    const setup = demoSetup();
    await setup.renameAsset(ROADMAP_ID, 'Renamed On Server');
    // The demo stamps updatedAt in milliseconds; a tie would leave the order to the ids.
    await tick(5);
    await setup.createAsset('base', 'Fresh Server File');
    renderOnDemo(setup, <HomeFilesCard columns={4} scopeProjectId={null} onOpen={() => {}} onAll={() => {}} />);
    expect(await screen.findByText('Fresh Server File')).toBeTruthy();
    const widget = await screen.findByRole('region', { name: 'Recent files' });
    const fileButtons = widget
      .querySelectorAll('button')
      ;
    const cards = [...fileButtons].filter((b) => b.textContent !== 'All files');
    expect(cards[0]?.textContent).toContain('Fresh Server File');
    expect(screen.getByText('Renamed On Server')).toBeTruthy();
    expectAbsent(screen.queryByText('Product Roadmap'));
  });

  it('a plain file kind renders in the widget without crashing', async () => {
    // The server lists a plain file; the widget must not reach for an editor icon it lacks.
    mount(<HomeFilesCard columns={4} scopeProjectId={null} onOpen={() => {}} onAll={() => {}} />, {
      intercept: async (path, base) => {
        if (!path.includes('/v1/workspace/assets?') || !path.includes('view=my_drive')) return null;
        const res = await base(path);
        const page = (await res.json()) as {
          data: { kind: string; title: string; updatedAt: string }[];
          nextCursor: string | null;
        };
        if (page.data[0]) {
          page.data[0].kind = 'file';
          page.data[0].title = 'Plain Upload';
          page.data[0].updatedAt = '2999-01-01T00:00:00.000Z';
        }
        return Response.json(page);
      },
    });
    expect(await screen.findByText('Plain Upload')).toBeTruthy();
  });

  it('loading: a quiet placeholder of the loaded height, announced as status', async () => {
    mount(<HomeFilesCard columns={4} scopeProjectId={null} onOpen={() => {}} onAll={() => {}} />, {
      intercept: async (path, base) => {
        if (path.includes('/v1/workspace/')) await tick(500);
        return base(path);
      },
    });
    const status = await screen.findByRole('status', { name: 'Loading files' });
    expect(status.className).toContain('min-h-[150px]');
    expect(await screen.findByText('Product Roadmap')).toBeTruthy();
    expectAbsent(screen.queryByRole('status', { name: 'Loading files' }));
  });

  it('error: shows Try again, and the retry loads the files', async () => {
    let failing = true;
    mount(<HomeFilesCard columns={4} scopeProjectId={null} onOpen={() => {}} onAll={() => {}} />, {
      intercept: (path) => (failing && path.includes('/v1/workspace/assets') ? fail500() : null),
    });
    expect(await screen.findByText('Couldn’t load your files.')).toBeTruthy();
    failing = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Product Roadmap')).toBeTruthy();
  });

  it('partial error: the files that came, plus one short line', async () => {
    mount(<HomeFilesCard columns={4} scopeProjectId={null} onOpen={() => {}} onAll={() => {}} />, {
      intercept: (path) =>
        path.includes('view=space') && path.includes('00637132') ? fail500() : null,
    });
    expect(await screen.findByText('Employee handbook')).toBeTruthy();
    expect(screen.getByText('Some files couldn’t load.')).toBeTruthy();
  });

  it('empty: no files answered, so no files yet', async () => {
    mount(<HomeFilesCard columns={4} scopeProjectId={null} onOpen={() => {}} onAll={() => {}} />, {
      intercept: (path) => {
        if (path.includes('/v1/workspace/assets')) return Response.json({ data: [], nextCursor: null });
        if (path.includes('/v1/workspace/spaces')) return Response.json({ data: [], nextCursor: null });
        return null;
      },
    });
    expect(await screen.findByText('No files yet.')).toBeTruthy();
  });

  it('no Workspace capability: no request is sent', async () => {
    const setup = mount(<HomeFilesCard columns={4} scopeProjectId={null} onOpen={() => {}} onAll={() => {}} />, {
      access: { config: API_ONLY, capabilities: [], migrated: [] },
    });
    expect(await screen.findByText('No files yet.')).toBeTruthy();
    await tick(100);
    expect(workspaceCalls(setup.recorded)).toEqual([]);
  });

  it('project scope with tasks: only linked files, and the other-projects count is true', async () => {
    mount(
      <HomeFilesCard columns={4} scopeProjectId={Q4_LAUNCH_PROJECT_ID} onOpen={() => {}} onAll={() => {}} onClearScope={() => {}} />
    );
    expect(await screen.findByText('Q4 Team Kickoff Deck')).toBeTruthy();
    expect(screen.getByText('Q4 Product Launch Plan')).toBeTruthy();
    expectAbsent(screen.queryByText('HR Compensation Guidelines'));
    expect(screen.getByText('9 more in other projects')).toBeTruthy();
  });

  it('project scope without tasks: scope and count line are gone', async () => {
    mount(<HomeFilesCard columns={4} scopeProjectId={Q4_LAUNCH_PROJECT_ID} onOpen={() => {}} onAll={() => {}} />, {
      access: { config: API_ONLY, capabilities: ['workspace'], migrated: ['workspace'] },
    });
    expect(await screen.findByText('Product Roadmap')).toBeTruthy();
    expectAbsent(screen.queryByText(/more in other projects/));
  });

  it('after a persona switch the previous person’s files are gone', async () => {
    mount(
      <>
        <SwitchToJordan />
        <HomeFilesCard columns={4} scopeProjectId={null} onOpen={() => {}} onAll={() => {}} />
      </>
    );
    expect(await screen.findByText('HR Compensation Guidelines')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Switch to Jordan' }));
    expect(await screen.findByText('Eng 1:1 Career Growth Notes (Private)')).toBeTruthy();
    await waitFor(() => expectAbsent(screen.queryByText('HR Compensation Guidelines')));
  });

  it('rail tab: six files with the server Space name, and Summarize stays', async () => {
    let summarized: string | null = null;
    mount(
      <HomeRailFiles
        scopeProjectId={null}
        scopeProjectName={null}
        onOpen={() => {}}
        onSummarize={(title) => { summarized = title; }}
        onClearScope={() => {}}
        onAll={() => {}}
      />
    );
    expect(await screen.findByText('Product Roadmap')).toBeTruthy();
    expect(screen.getAllByText('Engineering').length).toBeGreaterThan(0);
    const rows = screen.getAllByRole('button', { name: /Summarize/ });
    expect(rows.length).toBe(6);
    await userEvent.click(screen.getByRole('button', { name: 'Summarize Product Roadmap with Copilot' }));
    expect(summarized).toBe('Product Roadmap');
  });

  it('rail tab with a project scope: only linked files', async () => {
    mount(
      <HomeRailFiles
        scopeProjectId={Q4_LAUNCH_PROJECT_ID}
        scopeProjectName="Q4 Launch"
        onOpen={() => {}}
        onSummarize={() => {}}
        onClearScope={() => {}}
        onAll={() => {}}
      />
    );
    expect(await screen.findByText('Q4 Team Kickoff Deck')).toBeTruthy();
    expect(screen.getByText('9 more in other projects')).toBeTruthy();
    expectAbsent(screen.queryByText('HR Compensation Guidelines'));
  });
});

/** The whole Home module on the demo door, recording every Workspace request. */
function mountHomeModule() {
  const demo = createDemoRuntime();
  const recorded: string[] = [];
  const base = demo.fetch;
  const wrapped: FetchFn = async (path, init) => {
    recorded.push(path);
    return base(path, init);
  };
  demo.fetch = Object.assign(wrapped, { reset: base.reset, setActingUser: base.setActingUser });
  const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
  window.history.replaceState(null, '', '/');
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={[]} migrated={[]}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              <HomeModule />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  return recorded;
}

describe('Home requests only where the files are', () => {
  it('a Home without the files widget sends no Workspace request', async () => {
    window.localStorage.setItem(
      `achilles.home.layout.v1.${ALEX_ID}`,
      JSON.stringify([{ id: 'inbox', size: 'l' }])
    );
    const recorded = mountHomeModule();
    expect(await screen.findByRole('heading', { level: 1, name: /^Good / })).toBeTruthy();
    await tick(250);
    expect(workspaceCalls(recorded)).toEqual([]);
    expectAbsent(screen.queryByRole('region', { name: 'Recent files' }));
  });

  it('browsing the widget gallery shows Recent files without asking the server', async () => {
    window.localStorage.setItem(`achilles.home.layout.v1.${ALEX_ID}`, JSON.stringify([]));
    const recorded = mountHomeModule();
    await userEvent.click(await screen.findByRole('button', { name: 'Add widget' }));
    const gallery = await screen.findByRole('dialog', { name: 'Add widget' });
    expect(within(gallery).getAllByText('Recent files').length).toBeGreaterThan(0);
    await tick(250);
    expect(workspaceCalls(recorded)).toEqual([]);
  });

  it('the conversation view asks only on the Files tab', async () => {
    const recorded = mountHomeModule();
    const user = userEvent.setup();
    expect(await screen.findByRole('region', { name: 'Recent files' })).toBeTruthy();
    await waitFor(() => expect(workspaceCalls(recorded).length).toBeGreaterThan(0));
    recorded.length = 0;
    await tick(50);

    await user.type(screen.getByPlaceholderText(/Ask Copilot anything/), 'Summarize my files');
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('button', { name: 'Files' })).toBeTruthy();
    await tick(200);
    expect(workspaceCalls(recorded)).toEqual([]);

    await user.click(screen.getByRole('button', { name: 'Files' }));
    await waitFor(() => expect(workspaceCalls(recorded).length).toBeGreaterThan(0));
    // Product Roadmap is also a Copilot citation now that no-content files are AI-excluded, so scope to the rail.
    const rail = screen.getByRole('complementary');
    expect(await within(rail).findByText('Product Roadmap')).toBeTruthy();
  });
});
