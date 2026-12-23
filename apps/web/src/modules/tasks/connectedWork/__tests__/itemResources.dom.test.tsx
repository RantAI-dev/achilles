import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../../api/demoRuntime';
import { resetAllStores } from '../../../../store/resetRegistry';
import { useAchilles } from '../../../../store/AchillesContext';
import { useCalendarUiStore } from '../../../../store/calendarUiStore';
import type { TaskItem, TaskProject } from '../../../../types/achilles';
import { ItemResources } from '../ItemResources';
import { useWorkTeams } from '../../workTeams/useWorkTeams';
import { Providers, type RecordedCall } from './harness';

const ALEX = '94bcde57-5863-5a56-8dac-48bc39c90cef';
const Q4L_201 = '60427a51-1839-5278-941b-157048370968';
const PROJECT_ID = 'cd2950df-214e-5dc4-9888-99cb2f27d926';

const project: TaskProject = {
  id: PROJECT_ID,
  key: 'Q4L',
  name: 'Q4 Launch',
  color: '#000',
  description: '',
  leadId: ALEX,
  memberIds: [],
  visibility: 'company',
};

function baseTask(values: Partial<TaskItem> = {}): TaskItem {
  return {
    id: 'connected-task',
    key: 'Q4L-209',
    title: 'Checkout visual regression',
    completed: false,
    status: 'todo',
    dueDate: '2026-12-14',
    publishDate: '2026-12-15',
    bucket: 'upcoming',
    priority: 'medium',
    sourceType: 'docs',
    sourceLabel: 'Q4 Product Launch Plan',
    sourceModule: 'workspace',
    sourceEntityId: '5006adc9-ab6f-58c6-9997-b44aacfa4ef0',
    assigneeId: ALEX,
    reporterId: ALEX,
    projectId: PROJECT_ID,
    ...values,
  };
}

let latestApp: ReturnType<typeof useAchilles> | null = null;

function TaskHost({ item, itemId }: { item?: TaskItem; itemId?: string }) {
  const app = useAchilles();
  const teams = useWorkTeams();
  latestApp = app;
  const resolved = item ?? app.tasks.find((row) => row.id === itemId);
  if (!resolved) return null;
  return (
    <ItemResources
      item={resolved}
      teams={teams}
      items={app.tasks}
      projects={app.projects}
      open={() => {}}
      inContext={(task, key) => task.projectId === key.slice('project:'.length)}
    />
  );
}

beforeEach(() => {
  demoRuntime!.fetch.reset();
  resetAllStores();
  latestApp = null;
});

afterEach(() => cleanup());

describe('ItemResources', () => {
  it('shows the visible source, links and unlinks a resource without deleting it, and schedules a real Calendar block', async () => {
    const user = userEvent.setup();
    const recorded: RecordedCall[] = [];
    render(
      <Providers options={{ recorded }}>
        <TaskHost itemId={Q4L_201} />
      </Providers>
    );

    const source = await screen.findByRole('button', { name: /Q4 Product Launch Plan/ });
    expect(source).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Attach' }));
    expect(await screen.findByText(/Attach to Q4L-201/)).toBeTruthy();
    await user.click(await screen.findByRole('radio', { name: /Team Onboarding Guide/ }));
    await user.click(screen.getByRole('button', { name: 'Attach resource' }));

    expect(await screen.findByRole('button', { name: /^Team Onboarding Guide/ })).toBeTruthy();
    expect(
      recorded.filter((call) => call.method === 'POST' && call.path.includes('/v1/calendar/events'))
    ).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Show dates in My calendar' }));
    expect(await screen.findByRole('button', { name: 'Hide my markers' })).toBeTruthy();
    expect(
      recorded.filter((call) => call.method === 'POST' && call.path.includes('/v1/calendar/events'))
    ).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Unlink Team Onboarding Guide' }));
    await waitFor(() =>
      expectAbsent(screen.queryByRole('button', { name: /^Team Onboarding Guide/ }))
    );
    const docResponse = await demoRuntime!.fetch(
      '/v1/workspace/assets/59cd5757-90e0-5c1d-b6c4-0d478fabfd8c',
      { method: 'GET' }
    );
    expect(docResponse.status).toBe(200);

    await user.click(screen.getByRole('button', { name: 'Schedule time' }));
    const dateInput = await screen.findByLabelText('Date');
    fireEvent.change(dateInput, { target: { value: '2026-12-13' } });
    fireEvent.change(screen.getByLabelText('Starts'), { target: { value: '13:00' } });
    fireEvent.change(screen.getByLabelText('Duration (minutes)'), { target: { value: '45' } });
    await user.click(screen.getByRole('button', { name: 'Save to Calendar' }));

    expect(await screen.findByRole('button', { name: 'Open in Calendar' })).toBeTruthy();
    const eventPosts = recorded.filter(
      (call) => call.method === 'POST' && call.path.includes('/v1/calendar/events')
    );
    expect(eventPosts).toHaveLength(1);
    const body = eventPosts[0].body as Record<string, unknown>;
    expect(body.layer).toBe('personal');
    expect(body.attendeeIds).toEqual([]);
    expect(body.durationMinutes).toBe(45);
    expect(body.startLocal).toBe('2026-12-13T13:00:00');
    expect(String(body.title)).toContain('Review Q4 Product Launch Plan timeline section');
    expectAbsent(screen.queryByRole('button', { name: 'Schedule time' }));
    expect(latestApp!.tasks.find((row) => row.id === Q4L_201)?.dueDate).toBe('2026-12-01');
    expect(latestApp!.tasks.find((row) => row.id === Q4L_201)?.publishDate).toBeUndefined();

    await user.click(screen.getByRole('button', { name: 'Open in Calendar' }));
    expect(latestApp!.activeModule).toBe('calendar');
    expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-13');
  });

  it('never reveals a source the viewer cannot read', async () => {
    const item = baseTask({
      sourceEntityId: '00000000-0000-4000-8000-000000000999',
      sourceLabel: 'Secret private doc',
    });
    render(
      <Providers>
        <TaskHost item={item} />
      </Providers>
    );
    expect(await screen.findByText('Restricted source')).toBeTruthy();
    expectAbsent(screen.queryByText('Secret private doc'));
    expectAbsent(screen.queryByText(/00000000-0000-4000-8000-000000000999/));
  });

  it('shows a restricted source when Workspace permission is hidden', async () => {
    const item = baseTask();
    render(
      <Providers options={{ access: { capabilities: ['calendar'] } }}>
        <TaskHost item={item} />
      </Providers>
    );
    expect(await screen.findByText('Restricted source')).toBeTruthy();
    expectAbsent(screen.queryByText('Q4 Product Launch Plan'));
  });
});
