import { expectAbsent } from '../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import React from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useAchilles } from '../../../store/AchillesContext';
import { PHONE_QUERY } from '../../../lib/phone';
import { ProjectScopeMenu } from '../../../components/layout/ProjectScopeMenu';
import { TasksModule } from '../TasksModule';
import { TasksSidebarSection } from '../TasksSidebarSection';
import { useWorkTeams } from '../workTeams/useWorkTeams';
import { Providers, type RecordedCall } from '../connectedWork/__tests__/harness';

const ENGINEERING = 'abba459e-8f2d-5ac3-900c-5b961a21b6ff';
const Q4L_ID = 'cd2950df-214e-5dc4-9888-99cb2f27d926';
const WEB_ID = '65ef2363-8c21-50e8-915d-a24e02fc13d6';
const Q4L = `project:${Q4L_ID}`;

type App = ReturnType<typeof useAchilles>;
let appRef: App;

function Probe() {
  appRef = useAchilles();
  const wt = useWorkTeams();
  return (
    <output
      data-testid="calendar-probe"
      data-focus={wt.focus ?? ''}
      data-page={wt.page ? `${wt.page.kind}:${wt.page.kind === 'team' ? `${wt.page.teamId}:${wt.page.tab}` : wt.page.context}` : ''}
    />
  );
}

function mountCockpit(recorded: RecordedCall[] = [], path = '/tasks') {
  window.history.replaceState(null, '', path);
  return render(
    <Providers options={{ recorded }}>
      <Probe />
      <div className="h-dvh flex">
        <TasksSidebarSection />
        <TasksModule />
        <ProjectScopeMenu />
      </div>
    </Providers>
  );
}

const ready = async () => {
  await waitFor(() => expect(appRef.tasks.length).toBeGreaterThan(0), { timeout: 4000 });
};

function addTask(input: Parameters<App['addTask']>[0]) {
  let id = '';
  act(() => {
    id = appRef.addTask(input);
  });
  return id;
}

async function focusProjectAndOpenEngineering(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'All products & projects' }));
  await user.click(await screen.findByRole('button', { name: 'Focus on Q4 Launch' }));
  const engineering = await screen.findByRole('button', { name: /^Engineering/ });
  await user.click(engineering);
  expect(await screen.findByRole('tablist', { name: 'Team views' })).toBeTruthy();
  expect(screen.getByTestId('calendar-probe').dataset.focus).toBe(Q4L);
}

const realMatchMedia = window.matchMedia;

afterEach(() => {
  window.matchMedia = realMatchMedia;
});

describe('Team calendar and focus integration', () => {
  it('shows Publication with publish-date fallback, Deadline, Unscheduled and focus-aware work without writing personal events', async () => {
    const recorded: RecordedCall[] = [];
    const user = userEvent.setup();
    mountCockpit(recorded);
    await ready();
    const actor = appRef.currentUser.id;
    addTask({
      title: 'Launch pricing page',
      projectId: Q4L_ID,
      teamId: ENGINEERING,
      assigneeId: actor,
      dueDate: '2026-12-14',
      publishDate: '2026-12-15',
    });
    addTask({
      title: 'Pricing page brief',
      projectId: Q4L_ID,
      teamId: ENGINEERING,
      assigneeId: actor,
      dueDate: '2026-12-10',
    });
    addTask({
      title: 'Backlog idea',
      projectId: Q4L_ID,
      teamId: ENGINEERING,
      assigneeId: actor,
      dueDate: '',
    });
    addTask({
      title: 'Website focus check',
      projectId: WEB_ID,
      teamId: ENGINEERING,
      assigneeId: actor,
      dueDate: '2026-12-16',
    });

    await focusProjectAndOpenEngineering(user);
    await user.click(screen.getByRole('tab', { name: 'Calendar' }));
    await waitFor(() => expect(window.location.search).toBe(`?team=${ENGINEERING}&tab=calendar`));
    const calendar = await screen.findByRole('region', { name: 'Engineering calendar' });

    const publication = within(calendar).getByRole('button', { name: 'Publication' });
    const deadline = within(calendar).getByRole('button', { name: 'Deadline' });
    expect(publication.getAttribute('aria-pressed')).toBe('true');
    expect(deadline.getAttribute('aria-pressed')).toBe('false');

    expect(within(calendar).getByRole('button', { name: 'Publication: Launch pricing page' })).toBeTruthy();
    expectAbsent(within(calendar).queryByRole('button', { name: 'Deadline: Launch pricing page' }));
    expect(within(calendar).getByRole('button', { name: 'Deadline: Pricing page brief' })).toBeTruthy();
    expect(within(calendar).getByRole('button', { name: /Dec 15 · 1 entry/ })).toBeTruthy();
    expect(within(calendar).getByRole('button', { name: /Dec 14 · 0 entries/ })).toBeTruthy();
    expect(within(calendar).getByRole('button', { name: /Dec 10 · 1 entry/ })).toBeTruthy();
    const unscheduled = within(calendar).getByRole('region', { name: 'Unscheduled work' });
    expect(within(unscheduled).getByRole('button', { name: 'Unscheduled: Backlog idea' })).toBeTruthy();
    expectAbsent(within(calendar).queryByText('Website focus check'));

    await user.click(deadline);
    await waitFor(() => expect(deadline.getAttribute('aria-pressed')).toBe('true'));
    expect(publication.getAttribute('aria-pressed')).toBe('false');
    expect(within(calendar).getByRole('button', { name: 'Deadline: Launch pricing page' })).toBeTruthy();
    expectAbsent(within(calendar).queryByRole('button', { name: 'Publication: Launch pricing page' }));
    expect(within(calendar).getByRole('button', { name: /Dec 14 · 1 entry/ })).toBeTruthy();
    expect(within(calendar).getByRole('button', { name: /Dec 15 · 0 entries/ })).toBeTruthy();
    expect(within(calendar).getByRole('button', { name: /Dec 10 · 1 entry/ })).toBeTruthy();

    await user.click(within(calendar).getByRole('button', { name: 'Clear focus' }));
    expect(await within(calendar).findByRole('button', { name: 'Deadline: Website focus check' })).toBeTruthy();
    expect(screen.getByTestId('calendar-probe').dataset.focus).toBe('');
    expect(screen.getByTestId('calendar-probe').dataset.page).toBe(`team:${ENGINEERING}:calendar`);

    await user.click(within(calendar).getByRole('button', { name: 'Deadline: Launch pricing page' }));
    const inspector = await screen.findByRole('complementary', { name: /details$/ });
    expect(within(inspector).getByLabelText('Title')).toBeTruthy();

    expect(recorded.filter((call) => call.method !== 'GET')).toEqual([]);
  }, 30000);

  it('navigates from the top picker product focus to its Teams roster', async () => {
    const user = userEvent.setup();
    mountCockpit();
    await ready();
    await user.click(screen.getByRole('button', { name: 'All products & projects' }));
    await user.click(await screen.findByRole('button', { name: 'New product' }));
    const dialog = await screen.findByRole('dialog', { name: 'New product' });
    await user.type(within(dialog).getByLabelText('Product name'), 'Partner Portal');
    await user.click(within(dialog).getByRole('checkbox', { name: /Q4 Launch/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Create product' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'New product' })));
    expect(await screen.findByRole('heading', { level: 1, name: 'Partner Portal' })).toBeTruthy();

    expect(screen.getByTestId('calendar-probe').dataset.focus).toStartWith('product:');
    await user.click(screen.getByRole('button', { name: 'Clear focus' }));
    await user.click(screen.getByRole('button', { name: 'All products & projects' }));
    await user.click(await screen.findByRole('button', { name: 'Focus on Partner Portal' }));
    await user.click(screen.getByRole('button', { name: 'Teams' }));
    expect(await screen.findByRole('button', { name: 'People directory' })).toBeTruthy();
    const probe = screen.getByTestId('calendar-probe');
    expect(probe.dataset.focus).toStartWith('product:');
    expect(probe.dataset.page).toStartWith('roster:product:');
  }, 30000);

  it('restores a team calendar deep link without changing it', async () => {
    const path = `/tasks?team=${ENGINEERING}&tab=calendar`;
    mountCockpit([], path);
    await ready();
    expect(await screen.findByRole('region', { name: 'Engineering calendar' })).toBeTruthy();
    expect(window.location.pathname + window.location.search).toBe(path);
    expect(screen.getByTestId('calendar-probe').dataset.page).toBe(`team:${ENGINEERING}:calendar`);
  }, 20000);

  it('works on a phone for team calendar and opens the real full-screen inspector for a new task', async () => {
    window.matchMedia = ((query: string) =>
      ({
        matches: query === PHONE_QUERY,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList) as typeof window.matchMedia;
    const user = userEvent.setup();
    mountCockpit();
    await ready();
    const actor = appRef.currentUser.id;
    addTask({
      title: 'Phone publication',
      projectId: Q4L_ID,
      teamId: ENGINEERING,
      assigneeId: actor,
      dueDate: '2026-12-14',
      publishDate: '2026-12-15',
    });

    await user.click(screen.getByRole('button', { name: /^Engineering/ }));
    expect(await screen.findByRole('tablist', { name: 'Team views' })).toBeTruthy();
    await user.click(screen.getByRole('tab', { name: 'Calendar' }));
    const calendar = await screen.findByRole('region', { name: 'Engineering calendar' });
    expect(within(calendar).getByRole('button', { name: 'Publication: Phone publication' })).toBeTruthy();
    await user.click(within(calendar).getByRole('button', { name: 'Deadline' }));
    expect(await within(calendar).findByRole('button', { name: 'Deadline: Phone publication' })).toBeTruthy();

    await user.click(screen.getByRole('tab', { name: /^Work/ }));
    await user.click(screen.getByRole('button', { name: 'New task' }));
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    await user.type(within(dialog).getByLabelText('Title'), 'Phone partner brief');
    await user.click(within(dialog).getByRole('button', { name: 'Create work' }));
    const detail = await screen.findByRole('dialog', { name: /details$/ });
    expect((within(detail).getByLabelText('Title') as HTMLTextAreaElement).value).toBe('Phone partner brief');
    await user.click(within(detail).getByRole('button', { name: 'Back to Work' }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 400)));
    expectAbsent(screen.queryByRole('dialog', { name: /details$/ }));
  }, 30000);
});
