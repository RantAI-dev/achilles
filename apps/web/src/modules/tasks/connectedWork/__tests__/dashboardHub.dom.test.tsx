import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../../api/demoRuntime';
import { resetAllStores } from '../../../../store/resetRegistry';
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
  assigneeId: 'u1',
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
  const teams = useWorkTeams();
  return (
    <WorkHub
      kind="dashboard"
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

describe('WorkHub read-only dashboard', () => {
  it('groups visible work, saves a view, drills to Work and makes no Work writes', async () => {
    const user = userEvent.setup();
    const recorded: RecordedCall[] = [];
    const opened: unknown[] = [];
    const archived = { ...baseProject, id: 'p-archived', status: 'archived' as const };
    const items = [
      task('open', { title: 'Open item' }),
      task('blocked', { title: 'Blocked item', blockedByKey: 'OPEN' }),
      task('done', { title: 'Done item', completed: true, status: 'done' }),
      task('declined', { title: 'Declined item', completed: true, status: 'declined' }),
      task('epic', { title: 'Epic item', issueType: 'epic' }),
      task('archived', { title: 'Archived item', projectId: 'p-archived' }),
      task('outside', { title: 'Outside item', projectId: 'other' }),
    ];

    render(
      <Providers options={{ recorded }}>
        <SurfaceHost
          items={items}
          projects={[baseProject, archived]}
          onOpen={(destination) => opened.push(destination)}
        />
      </Providers>
    );

    expect(screen.getByText('Read only')).toBeTruthy();
    expect(screen.getByText('Achilles Work · Work items')).toBeTruthy();
    expect(screen.getAllByText('Blocked').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Done').length).toBeGreaterThan(0);
    expect(document.querySelector('[data-measure="total"]')?.textContent).toBe('4');
    expect(document.querySelector('[data-measure="active"]')?.textContent).toBe('2');
    expect(document.querySelector('[data-measure="blocked"]')?.textContent).toBe('1');
    expect(document.querySelector('[data-measure="done"]')?.textContent).toBe('2');

    await user.click(screen.getByRole('button', { name: 'Open To Do · 2 work items' }));
    const dialog = await screen.findByRole('dialog');
    expectAbsent(within(dialog).queryByText('Epic item'));
    expectAbsent(within(dialog).queryByText('Archived item'));
    expectAbsent(within(dialog).queryByText('Outside item'));
    await user.click(within(dialog).getByRole('button', { name: /Open item/ }));
    expect(opened).toEqual([{ kind: 'item', id: 'open' }]);

    await user.selectOptions(screen.getByLabelText('Scope'), 'open');
    expect(document.querySelector('[data-measure="total"]')?.textContent).toBe('2');
    await user.click(screen.getByRole('button', { name: /Save view/i }));
    await user.type(await screen.findByLabelText('View name'), 'Open per team');
    await user.click(screen.getByRole('button', { name: 'Save dashboard' }));
    expect(await screen.findByRole('button', { name: 'Open per team' })).toBeTruthy();

    await user.selectOptions(screen.getByLabelText('Scope'), 'all');
    expect(document.querySelector('[data-measure="total"]')?.textContent).toBe('4');
    await user.click(screen.getByRole('button', { name: 'Open per team' }));
    expect((screen.getByLabelText('Scope') as HTMLSelectElement).value).toBe('open');
    expect(document.querySelector('[data-measure="total"]')?.textContent).toBe('2');

    await user.click(screen.getByRole('button', { name: 'Delete saved view Open per team' }));
    await waitFor(() =>
      expectAbsent(screen.queryByRole('button', { name: 'Open per team' }))
    );
    expect(document.querySelector('[data-measure="total"]')?.textContent).toBe('2');

    const writes = recorded.filter(
      (call) =>
        call.method !== 'GET' &&
        (call.path.includes('/v1/work') ||
          call.path.includes('/v1/tasks') ||
          call.path.includes('/v1/items'))
    );
    expect(writes).toHaveLength(0);
  });
});
