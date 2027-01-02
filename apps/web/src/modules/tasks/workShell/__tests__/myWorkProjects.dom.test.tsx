import { afterEach, describe, expect, it } from 'bun:test';
import React, { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../../api/AccessProvider';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import type { TaskProject } from '../../../../types/achilles';
import type { WorkSurface } from '../../workSurface';
import { useWorkTeams } from '../../workTeams/useWorkTeams';
import { MyWork } from '../MyWork';

type App = ReturnType<typeof useAchilles>;

afterEach(() => {
  resetAllStores();
  localStorage.clear();
});

/** My work on a laptop; `shape` changes the project list the page sees, as a deleted or hidden project would. */
function mountMyWork() {
  const control: { app?: App; shape?: (fn: (projects: TaskProject[]) => TaskProject[]) => void } = {};
  const Body: React.FC = () => {
    const app = useAchilles();
    const teams = useWorkTeams();
    const [shape, setShape] = useState<(projects: TaskProject[]) => TaskProject[]>(() => (p: TaskProject[]) => p);
    control.app = app;
    control.shape = (fn) => setShape(() => fn);
    const surface: WorkSurface = {
      teams,
      items: app.tasks,
      projects: shape(app.projects),
      open: () => {},
      inContext: (task, key) => (key.startsWith('project:') ? task.projectId === key.slice(8) : false),
    };
    return <MyWork {...surface} bucket="all" isPhone={false} />;
  };
  render(
    <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={['contacts']}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <Body />
      </AchillesProvider>
    </AccessProvider>,
  );
  return { app: () => control.app!, shape: (fn: (projects: TaskProject[]) => TaskProject[]) => act(() => control.shape!(fn)) };
}

/** What has the keyboard focus, as short text: comparing DOM nodes makes a failure report hang. */
const focused = () => {
  const el = document.activeElement as HTMLElement | null;
  return el ? `${el.getAttribute('role') ?? el.tagName.toLowerCase()}:${el.getAttribute('aria-label') ?? el.textContent ?? ''}` : 'none';
};

async function ready(app: () => App) {
  await waitFor(() => expect(app()?.tasks.length ?? 0).toBeGreaterThan(0), { timeout: 5000 });
}

const openProject = (app: () => App) => {
  const mine = app().tasks.filter((t) => t.assigneeId === app().currentUser.id && t.projectId && t.issueType !== 'epic');
  return app().projects.find((p) => p.status !== 'archived' && mine.some((t) => t.projectId === p.id))!;
};

async function pickProject(name: string) {
  await userEvent.click(screen.getByRole('button', { name: /^Project: / }));
  await userEvent.click(await screen.findByRole('menuitemradio', { name }));
}

describe('My work views', () => {
  it('puts new work from a project view into that project', async () => {
    const { app } = mountMyWork();
    await ready(app);
    const project = openProject(app);
    await pickProject(project.name);

    const input = screen.getByRole('textbox', { name: 'Add a task' });
    await userEvent.type(input, 'Draft the brief{Enter}');
    await waitFor(() => expect(app().tasks.find((t) => t.title === 'Draft the brief')?.projectId).toBe(project.id));
    expect(await screen.findByText('Draft the brief')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'New work' }));
    const dialog = await screen.findByRole('dialog');
    expect((within(dialog).getByLabelText('Project') as HTMLSelectElement).value).toBe(project.id);
  }, 15000);

  it('stops filtering by a saved project that is gone or archived', async () => {
    const { app, shape } = mountMyWork();
    await ready(app);
    const project = openProject(app);
    await pickProject(project.name);
    const other = app().tasks.find(
      (t) => t.assigneeId === app().currentUser.id && t.projectId !== project.id && t.issueType !== 'epic' && !t.completed && t.status === 'todo',
    )!;
    await waitFor(() => expect(screen.queryByText(other.title) === null).toBe(true));

    shape((projects) => projects.filter((p) => p.id !== project.id));
    expect(screen.getByRole('button', { name: 'Project: All projects' })).toBeTruthy();
    expect(await screen.findByText(other.title)).toBeTruthy();

    shape((projects) => projects.map((p) => (p.id === project.id ? { ...p, status: 'archived' } : p)));
    expect(screen.getByRole('button', { name: 'Project: All projects' })).toBeTruthy();
    expect(screen.getByText(other.title)).toBeTruthy();
  }, 15000);

  it('names the sentence picks with their values', async () => {
    const { app } = mountMyWork();
    await ready(app);
    expect(screen.getByRole('button', { name: 'Project: All projects' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Group by: Due date' })).toBeTruthy();
  });

  it('keeps the keyboard focus on the search after Esc', async () => {
    const { app } = mountMyWork();
    await ready(app);
    await userEvent.click(screen.getByRole('button', { name: 'Search my work' }));
    const field = await screen.findByRole('searchbox', { name: 'Search my work' });
    await waitFor(() => expect(focused()).toBe('input:Search my work'));
    await userEvent.type(field, 'brief');
    fireEvent.keyDown(field, { key: 'Escape' });
    await waitFor(() => expect(focused()).toBe('button:Search my work'));
  });

  it('moves between the view tabs with the arrow keys', async () => {
    const { app } = mountMyWork();
    await ready(app);
    const table = screen.getByRole('tab', { name: 'Table' });
    table.focus();
    fireEvent.keyDown(table, { key: 'ArrowRight' });
    const board = screen.getByRole('tab', { name: 'Board' });
    expect(focused()).toBe('tab:Board');
    expect(board.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(board, { key: 'ArrowLeft' });
    expect(focused()).toBe('tab:Table');
    fireEvent.keyDown(table, { key: 'End' });
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    expect(focused()).toBe('tab:Table');
  });
});
