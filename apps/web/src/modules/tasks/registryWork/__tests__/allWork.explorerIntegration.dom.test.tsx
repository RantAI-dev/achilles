import { expectAbsent } from '../../../../test/expectAbsent';
import { describe, expect, it } from 'bun:test';
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AccessProvider } from '../../../../api/AccessProvider';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import type { WorkSurface } from '../../workSurface';
import { useWorkTeams } from '../../workTeams/useWorkTeams';
import { AllWork } from '../index';

type App = ReturnType<typeof useAchilles>;

function Harness() {
  const app = useAchilles();
  const teams = useWorkTeams();
  const surface: WorkSurface = {
    teams,
    items: app.tasks,
    projects: app.projects,
    open: () => undefined,
    inContext: (task, key) => {
      if (key.startsWith('project:')) return task.projectId === key.slice(8);
      if (key.startsWith('product:')) {
        return !!task.projectId && teams.productProjects(key).includes(task.projectId);
      }
      return false;
    },
  };
  return <AllWork {...surface} />;
}

function mount() {
  let app!: App;
  function Probe() {
    app = useAchilles();
    return null;
  }
  render(
    <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={['contacts']}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <Probe />
        <Harness />
      </AchillesProvider>
    </AccessProvider>,
  );
  return { app: () => app };
}

async function ready(app: () => App) {
  await waitFor(() => expect(app().tasks.length).toBeGreaterThan(0), { timeout: 4000 });
}

async function addOwned(create: (title: string) => string, title: string, app: () => App) {
  let id = '';
  act(() => {
    id = create(title);
  });
  await waitFor(() => expect(app().tasks.some((task) => task.id === id)).toBe(true));
  return app().tasks.find((task) => task.id === id)!;
}

describe('All Work explorer integration', () => {
  it('bulk applies only to selected rows visible under the current filters', async () => {
    const { app } = mount();
    await ready(app);
    const create = (title: string) =>
      app().addTask({
        title,
        projectId: undefined,
        assigneeId: app().currentUser.id,
        priority: 'medium',
      });
    const alpha = await addOwned(create, 'Bulk alpha unique', app);
    const beta = await addOwned(create, 'Bulk beta unique', app);
    const search = screen.getByLabelText('Search work list');
    fireEvent.change(search, { target: { value: alpha.key! } });
    await waitFor(() => expect(screen.queryByText('Bulk alpha unique')).toBeTruthy());
    fireEvent.click(screen.getByRole('checkbox', { name: `Select ${alpha.key}` }));

    fireEvent.change(search, { target: { value: beta.key! } });
    await waitFor(() => expect(screen.queryByText('Bulk beta unique')).toBeTruthy());
    await waitFor(() => expectAbsent(screen.queryByText('Bulk alpha unique')));
    const bulkButton = screen.getByRole('button', { name: 'Bulk edit' });
    expectAbsent(within(bulkButton).queryByText('1'));
    fireEvent.click(screen.getByRole('checkbox', { name: `Select ${beta.key}` }));
    expect(within(screen.getByRole('button', { name: 'Bulk edit' })).getByText('1')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Bulk edit' }));
    const dialog = screen.getByRole('dialog', { name: /Bulk edit/ });
    expect(within(dialog).getByText('1 selected')).toBeTruthy();
    expectAbsent(within(dialog).queryByText(/Bulk alpha unique/));
    fireEvent.change(within(dialog).getByLabelText('Priority'), { target: { value: 'urgent' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply changes' }));
    await waitFor(() => expect(app().tasks.find((task) => task.id === beta.id)?.priority).toBe('urgent'));
    expect(app().tasks.find((task) => task.id === alpha.id)?.priority).toBe('medium');
  }, 20000);

  it('marks a saved view dirty on local query edits and updates it without clobbering', async () => {
    const { app } = mount();
    await ready(app);
    const create = (title: string) =>
      app().addTask({
        title,
        projectId: undefined,
        assigneeId: app().currentUser.id,
      });
    await addOwned(create, 'Saved alpha unique', app);
    await addOwned(create, 'Saved beta unique', app);
    const search = screen.getByLabelText('Search work list');
    fireEvent.change(search, { target: { value: 'Saved alpha unique' } });
    await waitFor(() => expect(screen.getByText('1 item')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Save view' }));
    let dialog = screen.getByRole('dialog', { name: 'Save view' });
    fireEvent.change(within(dialog).getByLabelText('View name'), { target: { value: 'Alpha view' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Alpha view' })).toBeTruthy());
    expectAbsent(screen.queryByText('Modified'));

    fireEvent.change(search, { target: { value: 'Saved beta unique' } });
    await waitFor(() => expect(screen.getByText('1 item')).toBeTruthy());
    expect(screen.getByText('Modified')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Alpha view' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Save view' }));
    dialog = screen.getByRole('dialog', { name: 'Save view' });
    expect((within(dialog).getByLabelText('View name') as HTMLInputElement).value).toBe('Alpha view');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expectAbsent(screen.queryByText('Modified')));
    const options = [...(screen.getByLabelText('Saved views') as HTMLSelectElement).options];
    expect(options.filter((option) => option.text === 'Alpha view')).toHaveLength(1);

    // Editing again does not write the saved definition; restoring it re-reads the stored search.
    fireEvent.change(search, { target: { value: 'Saved alpha unique' } });
    await waitFor(() => expect(screen.getByText('1 item')).toBeTruthy());
    expect(screen.getByText('Modified')).toBeTruthy();
    const savedSelect = screen.getByLabelText('Saved views') as HTMLSelectElement;
    const savedId = [...savedSelect.options].find((option) => option.text === 'Alpha view')!.value;
    fireEvent.change(savedSelect, { target: { value: savedId } });
    await waitFor(() => expect((screen.getByLabelText('Search work list') as HTMLInputElement).value).toBe('Saved beta unique'));
    expectAbsent(screen.queryByText('Modified'));
  }, 20000);

  it('does not bring back a ticked row after a search hid it', async () => {
    const { app } = mount();
    await ready(app);
    const alpha = await addOwned((title) => app().addTask({ title, assigneeId: app().currentUser.id }), 'Hidden tick', app);
    const search = screen.getByLabelText('Search work list');
    fireEvent.change(search, { target: { value: alpha.key! } });
    fireEvent.click(await screen.findByRole('checkbox', { name: `Select ${alpha.key}` }));
    fireEvent.change(search, { target: { value: 'nothing matches this' } });
    await waitFor(() => expect(screen.getByText('0 items')).toBeTruthy());
    fireEvent.change(search, { target: { value: alpha.key! } });
    const box = await screen.findByRole('checkbox', { name: `Select ${alpha.key}` });
    expect(box.getAttribute('aria-checked') ?? String((box as HTMLInputElement).checked)).toBe('false');
  }, 20000);
});
