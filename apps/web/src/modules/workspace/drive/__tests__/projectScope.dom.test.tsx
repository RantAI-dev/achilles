// Project UI follows the tasks door: the Project column and badges render only there, and a
// project scope filters the loaded rows by the demo links — ignored entirely without tasks.
import { afterEach, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../../test/expectAbsent';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../../../api/errors';
import { useAchilles } from '../../../../store/AchillesContext';
import {
  createBulkFiles,
  driveRuntime,
  mountDrive,
  resetDemo,
  Q4_LAUNCH_PROJECT_ID,
  type RecordedRequest,
} from './demoDriveHarness';

afterEach(() => {
  cleanup();
  resetDemo();
});

/** The body rows of the list table. */
async function listRows(): Promise<HTMLElement[]> {
  const table = await screen.findByRole('table');
  return within(table).getAllByRole('row').slice(1);
}

/** A probe that scopes the Drive to the Q4 Launch project, as the shell's scope menu does. */
function ProjectScopeProbe() {
  const { setActiveProjectScope } = useAchilles();
  return (
    <button type="button" onClick={() => setActiveProjectScope(Q4_LAUNCH_PROJECT_ID)}>
      Scope to Q4 Launch
    </button>
  );
}

describe('project UI and the tasks door', () => {
  it('with tasks: the Project column and its badges render, and the scope filters rows', async () => {
    mountDrive(driveRuntime([]), { extra: <ProjectScopeProbe /> });
    const rows = await listRows();
    expect(screen.getByRole('columnheader', { name: 'Project' })).toBeTruthy();
    const launch = rows.find((r) => (r.textContent ?? '').includes('Q4 Product Launch Plan'))!;
    expect(within(launch).getByText('Q4L')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Scope to Q4 Launch' }));
    await waitFor(() =>
      expectAbsent(screen.queryByText('Personal Q1 Leadership Scratchpad'))
    );
    const scoped = await listRows();
    expect(scoped.some((r) => (r.textContent ?? '').includes('Q4 Product Launch Plan'))).toBe(true);
  });

  it('without tasks: no Project column or badges, and the scope is ignored', async () => {
    mountDrive(driveRuntime([]), {
      access: { capabilities: ['workspace'], migrated: ['workspace'] },
      extra: <ProjectScopeProbe />,
    });
    const rows = await listRows();
    expectAbsent(screen.queryByRole('columnheader', { name: 'Project' }));
    const launch = rows.find((r) => (r.textContent ?? '').includes('Q4 Product Launch Plan'))!;
    expectAbsent(within(launch).queryByText('Q4L'));

    await userEvent.click(screen.getByRole('button', { name: 'Scope to Q4 Launch' }));
    // The scope changes nothing: the unlinked My Drive file is still listed in Recent.
    expect(await screen.findByText('Personal Q1 Leadership Scratchpad')).toBeTruthy();
    expect((await listRows()).length).toBe(rows.length);
  });

  it('a scoped list whose next page fails shows the rows so far and Try again, and does not ask again by itself', async () => {
    await createBulkFiles(51);
    const recorded: RecordedRequest[] = [];
    let refuse = true;
    const runtime = driveRuntime(recorded, (req, body) => {
      if (refuse && req.path.includes('cursor=')) {
        throw new ApiError({ status: 500, code: 'internal', message: 'Internal error' });
      }
      return body;
    });
    mountDrive(runtime, { extra: <ProjectScopeProbe /> });
    await listRows();
    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    await screen.findByRole('heading', { level: 1, name: 'My Drive' });
    await userEvent.click(screen.getByRole('button', { name: 'Scope to Q4 Launch' }));

    const retry = await screen.findByRole('button', { name: 'Try again' });
    expectAbsent(screen.queryByRole('status', { name: 'Loading files' }));
    const asked = () => recorded.filter((r) => r.path.includes('cursor=')).length;
    const before = asked();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(asked()).toBe(before);

    refuse = false;
    await userEvent.click(retry);
    expect(await screen.findByText(/^No files linked to .+ yet\.$/)).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Try again' }));
  }, 30000);

  it('an opened file offers Link to Project only with tasks', async () => {
    const open = async () => {
      await listRows();
      await userEvent.click(screen.getByText('Personal Q1 Leadership Scratchpad'));
      await screen.findByRole('button', { name: 'Move to Space' });
      return screen.queryByRole('button', { name: 'Link to Project' });
    };
    mountDrive(driveRuntime([]));
    expect(await open()).toBeTruthy();
    cleanup();
    mountDrive(driveRuntime([]), { access: { capabilities: ['workspace'], migrated: ['workspace'] } });
    expectAbsent(await open());
  });
});
