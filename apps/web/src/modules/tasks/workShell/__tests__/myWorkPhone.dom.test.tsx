import { afterEach, describe, expect, it } from 'bun:test';
import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../../api/AccessProvider';
import { CURRENT_USER_ID, SEED_PROJECTS } from '../../../../data/seedData';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import type { WorkSurface } from '../../workSurface';
import { useWorkTeams } from '../../workTeams/useWorkTeams';
import { MyWork } from '../MyWork';

type App = ReturnType<typeof useAchilles>;

afterEach(() => {
  resetAllStores();
  localStorage.clear();
});

function mountPhone() {
  const control: { app?: App } = {};
  const Body: React.FC = () => {
    const app = useAchilles();
    const teams = useWorkTeams();
    control.app = app;
    const surface: WorkSurface = {
      teams,
      items: app.tasks,
      projects: app.projects,
      open: () => {},
      inContext: (task, key) => (key.startsWith('project:') ? task.projectId === key.slice(8) : false),
    };
    return <MyWork {...surface} bucket="all" isPhone />;
  };
  render(
    <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={['contacts']}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <Body />
      </AchillesProvider>
    </AccessProvider>,
  );
  return () => control.app!;
}

async function ready(app: () => App) {
  await waitFor(() => expect(app()?.tasks.length ?? 0).toBeGreaterThan(0), { timeout: 5000 });
}

const open = (app: () => App) =>
  app().tasks.filter((t) => t.assigneeId === app().currentUser.id && t.issueType !== 'epic' && t.status === 'todo' && !t.completed);

describe('My work on a phone', () => {
  it('applies a view project and says which one it is', async () => {
    const [project, second] = SEED_PROJECTS.filter((p) => p.status !== 'archived' && p.visibility === 'company');
    localStorage.setItem(
      `achilles.myWork.views.${CURRENT_USER_ID}`,
      JSON.stringify({
        views: [
          { id: 'q4', name: 'Q4 only', type: 'table', projectId: project.id, group: 'due' },
          { id: 'all', name: 'Everything', type: 'table', projectId: null, group: 'due' },
        ],
        current: 'q4',
      }),
    );
    const app = mountPhone();
    await ready(app);
    act(() => {
      app().addTask({ title: 'Inside the view project', projectId: project.id, assigneeId: CURRENT_USER_ID, status: 'todo' });
      app().addTask({ title: 'In another project', projectId: second.id, assigneeId: CURRENT_USER_ID, status: 'todo' });
    });
    expect(await screen.findByText('Inside the view project')).toBeTruthy();
    expect(screen.queryByText('In another project') === null).toBe(true);
    expect(screen.getByText(`Only ${project.name}`)).toBeTruthy();
  }, 15000);

  it('can still change the grouping', async () => {
    const app = mountPhone();
    await ready(app);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'View options' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Project' }));
    const project = app().projects.find((p) => open(app).some((t) => t.projectId === p.id))!;
    expect(await screen.findByRole('region', { name: project.name })).toBeTruthy();
  }, 15000);
});
