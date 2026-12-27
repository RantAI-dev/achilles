import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { AccessProvider } from '../../../../api/AccessProvider';
import { demoRuntime } from '../../../../api/demoRuntime';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { clearPersistedWorkspace } from '../../../../data/persistence';
import { CopilotDrawer } from '../../../../components/overlays/CopilotDrawer';
import { Providers } from '../../connectedWork/__tests__/harness';
import { HomeModule } from '../../../home/HomeModule';
import { API_ONLY, ME, scriptedRuntime, type Route } from '../../../../auth/__tests__/fakeServer';
import { emptyDataSource } from '../../../../data/emptySnapshot';
import { makeDetail, ok, routesFor } from '../../serverWork/copilot/__tests__/harness';

let latestApp: ReturnType<typeof useAchilles> | null = null;

function AppProbe() {
  latestApp = useAchilles();
  return null;
}

function CopilotHost() {
  const app = useAchilles();
  latestApp = app;
  const { setActiveModule, setCopilotOpen } = app;
  useEffect(() => {
    setActiveModule('tasks');
    setCopilotOpen(true);
  }, [setActiveModule, setCopilotOpen]);
  return <CopilotDrawer />;
}

beforeEach(() => {
  demoRuntime!.fetch.reset();
  resetAllStores();
  clearPersistedWorkspace();
  latestApp = null;
});

afterEach(() => cleanup());

describe('Copilot Work commands', () => {
  it('previews a create, writes once after confirmation and returns the deep link', async () => {
    const user = userEvent.setup();
    render(
      <Providers>
        <CopilotHost />
      </Providers>
    );
    const input = await screen.findByLabelText('Ask Copilot');
    await user.type(input, 'Buat task Cek harga');
    await user.click(screen.getByRole('button', { name: 'Send prompt' }));

    const dialogTitle = await screen.findByLabelText('Draft title');
    expect((dialogTitle as HTMLInputElement).value).toBe('Cek harga');
    expect(latestApp!.tasks.some((task) => task.title === 'Cek harga')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Confirm & create' }));

    await waitFor(() => expect(latestApp!.tasks.filter((task) => task.title === 'Cek harga')).toHaveLength(1));
    const created = latestApp!.tasks.find((task) => task.title === 'Cek harga')!;
    const link = await screen.findByRole('link', { name: 'Open work' });
    expect(link.getAttribute('href')).toBe(`/tasks?item=${encodeURIComponent(created.id)}`);
    expectAbsent(screen.queryByRole('button', { name: 'Confirm & create' }));
    expect(latestApp!.tasks.filter((task) => task.title === 'Cek harga')).toHaveLength(1);
  });

  it('lets the draft be edited before confirmation and writes the edited title once', async () => {
    const user = userEvent.setup();
    render(
      <Providers>
        <CopilotHost />
      </Providers>
    );
    const input = await screen.findByLabelText('Ask Copilot');
    await user.type(input, 'Buat task Draft lama{enter}');
    const draftInput = (await screen.findByLabelText('Draft title')) as HTMLInputElement;
    await user.clear(draftInput);
    expect((screen.getByLabelText('Draft title') as HTMLInputElement).value).toBe('');
    await user.type(screen.getByLabelText('Draft title'), 'Draft baru');
    await user.click(screen.getByRole('button', { name: 'Confirm & create' }));
    await waitFor(() => expect(latestApp!.tasks.some((task) => task.title === 'Draft baru')).toBe(true));
    expect(latestApp!.tasks.some((task) => task.title === 'Draft lama')).toBe(false);
  });

  it('refuses recurring and email commands without a preview, write or job', async () => {
    const user = userEvent.setup();
    render(
      <Providers>
        <CopilotHost />
      </Providers>
    );
    const input = await screen.findByLabelText('Ask Copilot');
    const before = latestApp!.tasks.length;
    await user.type(input, 'Setiap Jumat buat task laporan{enter}');
    expect(await screen.findByText(/Recurring or scheduled instructions aren't supported/i)).toBeTruthy();
    expectAbsent(screen.queryByLabelText('Draft title'));
    expect(latestApp!.tasks).toHaveLength(before);

    await user.type(screen.getByLabelText('Ask Copilot'), 'Kirim email status{enter}');
    expect(await screen.findByText(/Sending email or messages from Work commands isn't available/i)).toBeTruthy();
    expectAbsent(screen.queryByLabelText('Draft title'));
    expect(latestApp!.tasks).toHaveLength(before);
  });

  it('supports a direct read with citations and cancels without writing', async () => {
    const user = userEvent.setup();
    render(
      <Providers>
        <CopilotHost />
      </Providers>
    );
    const input = await screen.findByLabelText('Ask Copilot');
    const before = latestApp!.tasks.length;
    await user.type(input, 'Tampilkan blocker{enter}');
    expect(await screen.findByText(/1 blocked|No blocked work/i)).toBeTruthy();
    expectAbsent(screen.queryByLabelText('Draft title'));
    expect(latestApp!.tasks).toHaveLength(before);

    await user.type(screen.getByLabelText('Ask Copilot'), 'Buat task Batal{enter}');
    await screen.findByLabelText('Draft title');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expectAbsent(screen.queryByLabelText('Draft title')));
    expect(screen.getByText('Canceled')).toBeTruthy();
    expect(latestApp!.tasks.some((task) => task.title === 'Batal')).toBe(false);
  });

  it('runs the same immediate command from the inline Home Copilot composer', async () => {
    const user = userEvent.setup();
    render(
      <Providers>
        <HomeModule />
        <AppProbe />
      </Providers>
    );
    const input = await screen.findByPlaceholderText(/Ask Copilot anything/i);
    await user.type(input, 'Buat task Inline home draft{enter}');
    const draftInput = await screen.findByLabelText('Draft title');
    expect((draftInput as HTMLInputElement).value).toBe('Inline home draft');
    await user.click(screen.getByRole('button', { name: 'Confirm & create' }));
    await waitFor(() => expect(latestApp!.tasks.some((task) => task.title === 'Inline home draft')).toBe(true));
  });

  it('keeps an unassigned draft unassigned when changing its project in WorkCommandList', async () => {
    const user = userEvent.setup();
    render(
      <Providers>
        <CopilotHost />
      </Providers>
    );
    const input = await screen.findByLabelText('Ask Copilot');
    await user.type(input, 'Buat task Keep unassigned{enter}');
    const assigneeSelect = (await screen.findByLabelText('Draft assignee')) as HTMLSelectElement;
    await user.selectOptions(assigneeSelect, '');
    expect(assigneeSelect.value).toBe('');

    const projectSelect = screen.getByLabelText('Draft project') as HTMLSelectElement;
    const otherProject = [...projectSelect.options].find((opt) => opt.value && opt.value !== projectSelect.value);
    expect(otherProject).toBeTruthy();
    await user.selectOptions(projectSelect, otherProject!.value);
    expect((screen.getByLabelText('Draft assignee') as HTMLSelectElement).value).toBe('');

    await user.click(screen.getByRole('button', { name: 'Confirm & create' }));
    await waitFor(() =>
      expect(latestApp!.tasks.some((task) => task.title === 'Keep unassigned')).toBe(true),
    );
    expect(latestApp!.tasks.find((task) => task.title === 'Keep unassigned')?.assigneeId).toBeNull();
  });

  it('runs Work commands through the API engine in the global drawer, with API confirmation and no demo write', async () => {
    const user = userEvent.setup();
    const posts: unknown[] = [];
    const routes = routesFor({
      items: [],
      extra: {
        'POST /v1/work-items': (body) => {
          posts.push(body);
          const draft = body as { title: string };
          return ok(
            makeDetail({ id: 'new-task', key: 'WRK-9', title: draft.title }),
            201,
          );
        },
      },
    });
    const scripted = scriptedRuntime(routes, { migrated: ['tasks', 'copilot', 'home'] });
    scripted.runtime.setCapabilities(['tasks', 'copilot', 'home']);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={scripted.runtime}>
          <AccessProvider
            config={API_ONLY}
            capabilities={['tasks', 'copilot', 'home']}
            migrated={['tasks', 'copilot', 'home']}
          >
            <AchillesProvider dataSource={emptyDataSource(ME)}>
              <TooltipProvider>
                <CopilotHost />
              </TooltipProvider>
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>,
    );
    const input = await screen.findByLabelText('Ask Copilot');
    const before = latestApp!.tasks.length;
    await user.type(input, 'Buat task Cek harga{enter}');
    const draft = (await screen.findByLabelText('Draft title')) as HTMLInputElement;
    expect(draft.value).toBe('Cek harga');
    expect(posts).toHaveLength(0);
    expect(latestApp!.tasks).toHaveLength(before);
    await user.click(screen.getByRole('button', { name: 'Confirm & create' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ title: 'Cek harga', typeKey: 'task' });
    expect(await screen.findByText(/Created WRK-9/)).toBeTruthy();
    expect(latestApp!.tasks).toHaveLength(before);

    // Refusals and normal prompts stay out of the work API write path.
    await user.type(screen.getByLabelText('Ask Copilot'), 'Setiap Jumat buat task laporan{enter}');
    expect(await screen.findByText(/Recurring or scheduled instructions aren't supported/i)).toBeTruthy();
    expect(posts).toHaveLength(1);
    await user.type(screen.getByLabelText('Ask Copilot'), 'Setujui permintaan{enter}');
    expect(await screen.findByText(/can't approve requests/i)).toBeTruthy();
    const callsBeforeNormal = scripted.calls.length;
    await user.type(screen.getByLabelText('Ask Copilot'), 'Give me today’s workspace brief{enter}');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      scripted.calls
        .slice(callsBeforeNormal)
        .filter((call) => !call.key.startsWith('GET /v1/') || /work-items|projects|products|teams|directory/.test(call.key)),
    ).toEqual([]);
    expect(posts).toHaveLength(1);
  });

  it('runs the same API Work command from the inline Home composer without writing before confirm', async () => {
    const user = userEvent.setup();
    const posts: unknown[] = [];
    const routes = routesFor({
      items: [],
      extra: {
        'POST /v1/work-items': (body) => {
          posts.push(body);
          const draft = body as { title: string };
          return ok(
            makeDetail({ id: 'home-task', key: 'WRK-10', title: draft.title }),
            201,
          );
        },
      },
    });
    const scripted = scriptedRuntime(routes, { migrated: ['tasks', 'copilot', 'home'] });
    scripted.runtime.setCapabilities(['tasks', 'copilot', 'home']);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={scripted.runtime}>
          <AccessProvider
            config={API_ONLY}
            capabilities={['tasks', 'copilot', 'home']}
            migrated={['tasks', 'copilot', 'home']}
          >
            <AchillesProvider dataSource={emptyDataSource(ME)}>
              <TooltipProvider>
                <HomeModule />
                <AppProbe />
              </TooltipProvider>
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>,
    );
    const input = await screen.findByPlaceholderText(/Ask Copilot anything/i);
    const before = latestApp!.tasks.length;
    await user.type(input, 'Buat task Inline api draft{enter}');
    const draft = (await screen.findByLabelText('Draft title')) as HTMLInputElement;
    expect(draft.value).toBe('Inline api draft');
    expect(posts).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Confirm & create' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(await screen.findByText(/Created WRK-10/)).toBeTruthy();
    expect(latestApp!.tasks).toHaveLength(before);
  });

});
