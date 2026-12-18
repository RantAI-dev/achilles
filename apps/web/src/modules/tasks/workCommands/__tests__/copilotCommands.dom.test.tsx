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
    expect(screen.queryByRole('button', { name: 'Confirm & create' })).toBeNull();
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
    expect(screen.queryByLabelText('Draft title')).toBeNull();
    expect(latestApp!.tasks).toHaveLength(before);

    await user.type(screen.getByLabelText('Ask Copilot'), 'Kirim email status{enter}');
    expect(await screen.findByText(/Sending email or messages from Work commands isn't available/i)).toBeTruthy();
    expect(screen.queryByLabelText('Draft title')).toBeNull();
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
    expect(screen.queryByLabelText('Draft title')).toBeNull();
    expect(latestApp!.tasks).toHaveLength(before);

    await user.type(screen.getByLabelText('Ask Copilot'), 'Buat task Batal{enter}');
    await screen.findByLabelText('Draft title');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByLabelText('Draft title')).toBeNull());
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

  it('never simulates a successful write on a server door without the APIs', async () => {
    const user = userEvent.setup();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <AccessProvider
        config={{ mode: 'api', hybrid: false }}
        capabilities={['tasks', 'copilot', 'home']}
        migrated={['tasks', 'copilot', 'home']}
      >
        <RuntimeProvider
          runtime={{
            router: { auth: demoRuntime!.fetch as never, forFeature: () => demoRuntime!.fetch as never, external: () => demoRuntime!.fetch },
            setActingUser: () => {},
            resetDemo: () => {},
          }}
        >
          <QueryClientProvider client={qc}>
            <AchillesProvider dataSource={seedWorkspaceDataSource}>
              <TooltipProvider>
                <CopilotHost />
              </TooltipProvider>
            </AchillesProvider>
          </QueryClientProvider>
        </RuntimeProvider>
      </AccessProvider>
    );
    const input = await screen.findByLabelText('Ask Copilot');
    const before = latestApp!.tasks.length;
    await user.type(input, 'Buat task Server fallback{enter}');
    const alert = await screen.findByText(/server work-items API/i);
    expect(alert).toBeTruthy();
    expect(screen.queryByLabelText('Draft title')).toBeNull();
    expect(latestApp!.tasks).toHaveLength(before);
  });
});
