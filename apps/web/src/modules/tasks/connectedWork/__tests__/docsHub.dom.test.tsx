import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../../api/demoRuntime';
import { resetAllStores } from '../../../../store/resetRegistry';
import { useAchilles } from '../../../../store/AchillesContext';
import { WorkHub } from '../WorkHub';
import { useWorkTeams } from '../../workTeams/useWorkTeams';
import { Providers } from './harness';

const PROJECT_ID = 'cd2950df-214e-5dc4-9888-99cb2f27d926';
const CONTEXT = `project:${PROJECT_ID}` as const;

function SurfaceHost() {
  const app = useAchilles();
  const teams = useWorkTeams();
  return (
    <WorkHub
      kind="docs"
      context={CONTEXT}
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
});

afterEach(() => {
  cleanup();
});

describe('WorkHub docs', () => {
  it('links an existing Workspace document, pins the context link and unlinks without deleting', async () => {
    const user = userEvent.setup();
    render(
      <Providers>
        <SurfaceHost />
      </Providers>
    );

    const linkButtons = await screen.findAllByRole('button', { name: /Link existing/i });
    await user.click(linkButtons[0]);

    expect(await screen.findByText('Link existing document')).toBeTruthy();
    await user.click(await screen.findByRole('radio', { name: /Q4 Product Launch Plan/i }));
    await user.click(screen.getByRole('button', { name: 'Link document' }));

    expect(await screen.findByRole('button', { name: 'Open Q4 Product Launch Plan' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Pin Q4 Product Launch Plan' }));
    expect(await screen.findByText('Pinned')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Unpin Q4 Product Launch Plan' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Unlink Q4 Product Launch Plan' }));
    await waitFor(() => expect(screen.getByText('No documents linked yet')).toBeTruthy());

    const stillThere = await demoRuntime!.fetch(
      '/v1/workspace/assets/5006adc9-ab6f-58c6-9997-b44aacfa4ef0',
      { method: 'GET' }
    );
    expect(stillThere.status).toBe(200);
    const body = (await stillThere.json()) as { title: string };
    expect(body.title).toBe('Q4 Product Launch Plan');
  });

  it('creates a real Workspace doc and links it to the context', async () => {
    const user = userEvent.setup();
    render(
      <Providers>
        <SurfaceHost />
      </Providers>
    );
    const newButtons = await screen.findAllByRole('button', { name: /New doc/i });
    await user.click(newButtons[0]);
    await user.type(screen.getByLabelText('Document title'), 'Launch notes');
    await user.click(screen.getByRole('button', { name: 'Create doc' }));

    expect(await screen.findByRole('button', { name: 'Open Launch notes' })).toBeTruthy();
    const response = await demoRuntime!.fetch('/v1/workspace/assets?view=my_drive&limit=100', {
      method: 'GET',
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { title: string }[] };
    expect(body.data.some((row) => row.title === 'Launch notes')).toBe(true);
  });

  it('hides document actions when Workspace permission is not granted', async () => {
    render(
      <Providers options={{ access: { capabilities: ['calendar'] } }}>
        <SurfaceHost />
      </Providers>
    );
    expect(await screen.findByText('Workspace documents are not available')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /Link existing/i }));
    expectAbsent(screen.queryByRole('button', { name: /New doc/i }));
  });
});
