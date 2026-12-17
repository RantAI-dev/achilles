// Project UI follows the tasks door: the Project column and badges render only there, and a
// project scope filters the loaded rows by the demo links — ignored entirely without tasks.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useAchilles } from '../../../../store/AchillesContext';
import {
  driveRuntime,
  mountDrive,
  resetDemo,
  Q4_LAUNCH_PROJECT_ID,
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
      expect(screen.queryByText('Personal Q1 Leadership Scratchpad')).toBeNull()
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
    expect(screen.queryByRole('columnheader', { name: 'Project' })).toBeNull();
    const launch = rows.find((r) => (r.textContent ?? '').includes('Q4 Product Launch Plan'))!;
    expect(within(launch).queryByText('Q4L')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Scope to Q4 Launch' }));
    // The scope changes nothing: the unlinked My Drive file is still listed in Recent.
    expect(await screen.findByText('Personal Q1 Leadership Scratchpad')).toBeTruthy();
    expect((await listRows()).length).toBe(rows.length);
  });
});
