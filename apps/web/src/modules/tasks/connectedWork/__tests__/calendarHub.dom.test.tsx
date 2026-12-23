import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../../api/demoRuntime';
import { resetAllStores } from '../../../../store/resetRegistry';
import { useAchilles } from '../../../../store/AchillesContext';
import type { TaskItem, TaskProject } from '../../../../types/achilles';
import { WorkHub } from '../WorkHub';
import { useWorkTeams } from '../../workTeams/useWorkTeams';
import { Providers, type RecordedCall } from './harness';

const PROJECT_ID = 'cd2950df-214e-5dc4-9888-99cb2f27d926';
const CONTEXT = `project:${PROJECT_ID}` as const;

const baseProject: TaskProject = {
  id: PROJECT_ID,
  key: 'Q4L',
  name: 'Q4 Launch',
  color: '#000',
  description: '',
  leadId: 'u1',
  memberIds: [],
  visibility: 'company',
};

const task = (id: string, values: Partial<TaskItem> = {}): TaskItem => ({
  id,
  key: id.toUpperCase(),
  title: `Task ${id}`,
  completed: false,
  status: 'todo',
  dueDate: '',
  bucket: 'upcoming',
  priority: 'medium',
  sourceType: 'personal',
  sourceLabel: '',
  sourceModule: 'tasks',
  assigneeId: '94bcde57-5863-5a56-8dac-48bc39c90cef',
  projectId: PROJECT_ID,
  ...values,
});

function SurfaceHost({
  items,
  projects,
  onOpen,
}: {
  items: TaskItem[];
  projects: TaskProject[];
  onOpen: (destination: unknown) => void;
}) {
  const app = useAchilles();
  const teams = useWorkTeams();
  return (
    <WorkHub
      kind="calendar"
      context={CONTEXT}
      teams={teams}
      items={items}
      projects={projects}
      open={(destination) => onOpen(destination)}
      inContext={(task, key) => task.projectId === key.slice('project:'.length)}
    />
  );
}

beforeEach(() => {
  demoRuntime!.fetch.reset();
  resetAllStores();
});

afterEach(() => cleanup());

describe('WorkHub calendar', () => {
  it('shows due and publication dates, opens day drilldown and opts into My calendar without creating events', async () => {
    const user = userEvent.setup();
    const recorded: RecordedCall[] = [];
    const opened: unknown[] = [];
    const archived = { ...baseProject, id: 'p-archived', status: 'archived' as const };
    const items = [
      task('a', {
        title: 'Launch brief',
        dueDate: '2026-12-14',
        publishDate: '2026-12-15',
      }),
      task('b', { title: 'Checkout QA', dueDate: '2026-12-15' }),
      task('epic', { title: 'Launch epic', issueType: 'epic', dueDate: '2026-12-15' }),
      task('old', {
        title: 'Archived work',
        projectId: archived.id,
        dueDate: '2026-12-15',
      }),
      task('outside', { title: 'Outside work', projectId: 'other', dueDate: '2026-12-15' }),
    ];

    render(
      <Providers options={{ recorded }}>
        <SurfaceHost
          items={items}
          projects={[baseProject, archived]}
          onOpen={(d) => opened.push(d)}
        />
      </Providers>
    );

    expect(await screen.findByText('December 2026')).toBeTruthy();
    expectAbsent(screen.queryByText('Launch epic'));
    expectAbsent(screen.queryByText('Archived work'));
    expectAbsent(screen.queryByText('Outside work'));

    await user.click(screen.getByRole('button', { name: /Tue, Dec 15 · 2 entries/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Publication: Launch brief' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Deadline: Checkout QA' })).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Deadline: Checkout QA' }));
    expect(opened).toEqual([{ kind: 'item', id: 'b' }]);

    await user.click(screen.getByRole('button', { name: /Show in My calendar/i }));
    expect(await screen.findByRole('button', { name: /In My calendar/i })).toBeTruthy();
    expect(screen.getByText(/appear as free markers in My calendar/i)).toBeTruthy();
    await waitFor(() =>
      expect(recorded.filter((call) => call.method === 'POST' && call.path.includes('/v1/calendar/events'))).toHaveLength(0)
    );

    await user.click(screen.getByRole('button', { name: /In My calendar/i }));
    expect(await screen.findByRole('button', { name: /Show in My calendar/i })).toBeTruthy();
  });

  it('lists linked meetings visible to the viewer and ignores private calendar blocks', async () => {
    const items = [
      task('meeting-task', {
        title: 'Prep launch sync',
        sourceType: 'meetings',
        sourceModule: 'meetings',
        sourceEntityId: 'a7ea9f50-e6c1-59e6-8e0c-838577f3c4bb',
        dueDate: '2026-12-11',
      }),
    ];
    render(
      <Providers>
        <SurfaceHost items={items} projects={[baseProject]} onOpen={() => {}} />
      </Providers>
    );

    expect(await screen.findByText('Linked meetings')).toBeTruthy();
    expect(await screen.findByText(/weekly product sync/i)).toBeTruthy();
    expectAbsent(screen.queryByText('Roadmap writing'));
  });
});
