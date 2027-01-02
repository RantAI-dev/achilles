import { expectAbsent } from '../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { demoRuntime } from '../../../api/demoRuntime';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { PHONE_QUERY } from '../../../lib/phone';
import { TasksSidebarSection } from '../TasksSidebarSection';
import { useWorkTeams } from '../workTeams/useWorkTeams';
import { WorkTeamsPage } from '../workTeams/ui/WorkTeamsPage';

const CAPS = ['contacts', 'tasks', 'workspace', 'admin', 'admin.teams'];
const originalMatchMedia = window.matchMedia;

function setPhone(phone: boolean) {
  window.matchMedia = ((query: string) =>
    ({
      matches: query === PHONE_QUERY ? phone : false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList);
}

type Control = { app?: ReturnType<typeof useAchilles>; teams?: ReturnType<typeof useWorkTeams> };

function mount() {
  const control: Control = {};
  const Body = () => {
    control.app = useAchilles();
    const wt = useWorkTeams();
    control.teams = wt;
    return (
      <div>
        <TasksSidebarSection />
        {wt.page && <WorkTeamsPage onCreateWork={() => {}} />}
      </div>
    );
  };
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={CAPS}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <TooltipProvider>
            <Body />
          </TooltipProvider>
        </AchillesProvider>
      </AccessProvider>
    </QueryClientProvider>
  );
  return control;
}

// Focus as short text: comparing DOM nodes in a failed expect makes bun hang.
const focused = () => {
  const el = document.activeElement as HTMLElement | null;
  return `${el?.tagName}:${el?.getAttribute('aria-label') ?? ''}`;
};

afterEach(() => {
  window.matchMedia = originalMatchMedia;
  demoRuntime!.fetch.reset();
});

describe('Team details panel', () => {
  it('closes on Esc, gives the focus back to the team name and names each project contact', async () => {
    const user = userEvent.setup();
    const control = mount();
    await user.click(screen.getByRole('button', { name: 'Engineering' }));
    await user.click(await screen.findByRole('button', { name: 'Engineering details' }));
    const details = await screen.findByRole('complementary', { name: 'Engineering details' });

    const team = control.teams!.page!.kind === 'team' ? control.teams!.page!.teamId : '';
    const links = control.teams!.links.filter((l) => l.teamId === team);
    expect(links.length > 0).toBe(true);
    const projects = within(details).getByRole('list', { name: 'Linked projects' });
    for (const link of links) {
      const me = link.roles[control.app!.currentUser.id];
      const contact = control.app!.users.find((u) => u.id === link.contactId);
      expect(projects.textContent).toContain(me ? `You · ${me}` : contact ? contact.name : 'Contact needed');
    }

    await user.keyboard('{Escape}');
    await waitFor(() => expectAbsent(screen.queryByRole('complementary', { name: 'Engineering details' })));
    await waitFor(() => expect(focused()).toBe('BUTTON:Engineering details'));
  });

  it('leaves declined work out of the open count', async () => {
    const user = userEvent.setup();
    const control = mount();
    await user.click(screen.getByRole('button', { name: 'Engineering' }));
    const name = await screen.findByRole('button', { name: 'Engineering details' });
    const before = Number(name.textContent?.match(/\d+$/)?.[0]);
    const page = control.teams!.page!;
    const open = control.teams!.work(page.kind === 'team' ? page.teamId : '', null, false).filter((t) => !t.completed && t.status !== 'done');
    // Saved work can be declined without the completed flag (server and seed data); it is still closed.
    // Only some items may be declined from where they are; the first one that takes it is enough.
    let declined = false;
    act(() => {
      for (const task of open) if (!declined) declined = control.app!.updateTask(task.id, { status: 'declined', completed: false });
    });
    expect(declined).toBe(true);
    await waitFor(() => expect(Number(name.textContent?.match(/\d+$/)?.[0])).toBe(before - 1));
  });

  it('is a page of its own on a phone, with a visible way back', async () => {
    setPhone(true);
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole('button', { name: 'Engineering' }));
    await user.click(await screen.findByRole('button', { name: 'Engineering details' }));
    const details = await screen.findByRole('complementary', { name: 'Engineering details' });
    expect(details.className).toContain('max-md:fixed');
    await user.click(within(details).getByRole('button', { name: 'Back to team' }));
    await waitFor(() => expectAbsent(screen.queryByRole('complementary', { name: 'Engineering details' })));
  });
});
