import { afterEach, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import type { WorkProject } from '../../../../../api/clients/work/contexts';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { ServerContexts } from '../index';
import { mountServerContexts, ok, OWNER } from './harness';

afterEach(() => resetAllStores());

const PROJECT = {
  id: 'prj-1', key: 'ALP', name: 'Apollo Launch', description: 'Launch the product', color: '#2563eb',
  visibility: 'company', leadId: OWNER.id, ownerTeamId: null, memberIds: [OWNER.id], state: 'active',
  version: 1, targetOn: null, baselineTargetOn: null, budgetAccess: 'manage',
} as unknown as WorkProject;

let readAgain: (project: WorkProject) => void = () => {};

function Host() {
  const [project, setProject] = useState(PROJECT);
  readAgain = setProject;
  return <ServerContexts view="settings" project={project} open={() => {}} />;
}

it('keeps an edit and its version when a newer project is read', async () => {
  const { calls } = mountServerContexts(<Host />, {
    routes: {
      'PATCH /v1/projects/prj-1': () => ok({ ...PROJECT, name: 'Orion', version: 3 }),
    },
  });
  const name = (await screen.findByLabelText('Project name')) as HTMLInputElement;

  // Untouched, the form follows what is read.
  act(() => readAgain({ ...PROJECT, description: 'Changed elsewhere', version: 2 }));
  await waitFor(() => expect(screen.getByDisplayValue('Changed elsewhere')).toBeTruthy());

  fireEvent.change(name, { target: { value: 'Orion' } });
  act(() => readAgain({ ...PROJECT, description: 'Changed again', version: 3 }));
  expect(name.value).toBe('Orion');
  fireEvent.click(screen.getByRole('button', { name: 'Save project' }));
  await waitFor(() => expect(calls.some((call) => call.key.startsWith('PATCH'))).toBe(true));
  expect(calls.find((call) => call.key.startsWith('PATCH'))!.body).toMatchObject({ expectedVersion: 2 });
});
