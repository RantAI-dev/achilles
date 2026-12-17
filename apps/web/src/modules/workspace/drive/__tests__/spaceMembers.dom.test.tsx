// Space members through the API hooks: each row changes at once on its own, and the server's
// refusals (a guest, a member row on a team Space) show under the row they belong to.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  JORDAN_ID,
  PersonaSwitcher,
  driveRuntime,
  mountDrive,
  resetDemo,
  switchToUser,
  waitForRequest,
  type DemoRewrite,
  type RecordedRequest,
} from './demoDriveHarness';

afterEach(() => {
  cleanup();
  resetDemo();
});

function mountAs(personaId: string, recorded: RecordedRequest[], rewrite?: DemoRewrite) {
  const utils = mountDrive(driveRuntime(recorded, rewrite), { extra: <PersonaSwitcher /> });
  act(() => switchToUser!(personaId));
  return utils;
}

async function openEngineeringSettings() {
  await userEvent.click(await screen.findByRole('button', { name: 'Engineering' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Space settings' }));
  return screen.findByRole('dialog', { name: 'Space Settings' });
}

/** Picks a person's role in the add list and clicks Add, with the filter narrowed to them. */
async function addPerson(dialog: HTMLElement, name: string, role: string) {
  await userEvent.type(within(dialog).getByLabelText('Filter people to add'), name);
  await userEvent.click(within(dialog).getByRole('combobox', { name: `Role for ${name}` }));
  await userEvent.click(await screen.findByRole('option', { name: role }));
  await userEvent.click(within(dialog).getByRole('button', { name: `Add ${name}` }));
}

describe('Space members', () => {
  it('refuses a guest with the server message on their row', async () => {
    const recorded: RecordedRequest[] = [];
    mountAs(JORDAN_ID, recorded);
    const dialog = await openEngineeringSettings();
    await within(dialog).findByText('Add a member');

    await addPerson(dialog, 'Taylor Scott', 'Manager');

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('non-guest');
    await waitForRequest(
      recorded,
      (r) => r.method === 'PUT' && r.path.includes('/members/')
    );
    // The row is still addable, not silently dropped.
    expect(within(dialog).getByRole('button', { name: 'Add Taylor Scott' })).toBeTruthy();
  });

  it('adds a manager at once, refuses a member row on a team Space, then removes them', async () => {
    const recorded: RecordedRequest[] = [];
    mountAs(JORDAN_ID, recorded);
    const dialog = await openEngineeringSettings();
    await within(dialog).findByText('Add a member');

    await addPerson(dialog, 'David Kim', 'Manager');

    // David's own row appears, showing his role, changed by itself.
    expect(await within(dialog).findByRole('button', { name: 'Remove David Kim' })).toBeTruthy();
    expect(within(dialog).queryAllByRole('button', { name: 'Add David Kim' })).toHaveLength(0);
    const put = await waitForRequest(recorded, (r) => r.method === 'PUT');
    expect(put.body).toEqual({ role: 'manager' });

    // A team Space holds no member rows; the server refuses and the row says so.
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Role for David Kim' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Member' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('Only a private Space');
    expect(within(dialog).getByRole('combobox', { name: 'Role for David Kim' })).toBeTruthy();

    // Remove is its own request too.
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove David Kim' }));
    // He can be added again, so he is in the list below and no longer a member.
    expect(await within(dialog).findByRole('button', { name: 'Add David Kim' })).toBeTruthy();
    await waitForRequest(recorded, (r) => r.method === 'DELETE' && r.path.includes('/members/'));
  });

  it('keeps one row pending without blocking the others', async () => {
    const recorded: RecordedRequest[] = [];
    let release!: (value: unknown) => void;
    const gate = new Promise<unknown>((res) => {
      release = res;
    });
    const rewrite: DemoRewrite = (req, body) =>
      req.method === 'PUT' ? gate.then(() => body) : body;
    mountAs(JORDAN_ID, recorded, rewrite);
    const dialog = await openEngineeringSettings();
    await within(dialog).findByText('Add a member');

    await userEvent.type(within(dialog).getByLabelText('Filter people to add'), 'David');
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Role for David Kim' }));
    await userEvent.click(screen.getByRole('option', { name: 'Manager' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add David Kim' }));
    await waitForRequest(recorded, (r) => r.method === 'PUT');

    // Clearing the filter brings the other candidates back: theirs stay usable, David's does not.
    await userEvent.clear(within(dialog).getByLabelText('Filter people to add'));
    expect(within(dialog).getByText('Maya Patel')).toBeTruthy();
    const add = (name: string) => within(dialog).getByRole('button', { name: `Add ${name}` });
    expect(add('David Kim').hasAttribute('disabled')).toBe(true);
    expect(add('Maya Patel').hasAttribute('disabled')).toBe(false);
    expect(within(dialog).getByRole('status')).toBeTruthy();

    release(null);
    expect(
      await within(dialog).findByRole('button', { name: 'Remove David Kim' })
    ).toBeTruthy();
  });

  it('a refusal stays on its row while another row is changed', async () => {
    mountAs(JORDAN_ID, []);
    const dialog = await openEngineeringSettings();
    await within(dialog).findByText('Add a member');
    await addPerson(dialog, 'Taylor Scott', 'Manager');
    await within(dialog).findByRole('alert');

    const filter = within(dialog).getByLabelText('Filter people to add');
    await userEvent.clear(filter);
    await addPerson(dialog, 'David Kim', 'Manager');
    await userEvent.clear(filter);
    await within(dialog).findByRole('button', { name: 'Remove David Kim' });
    expect(within(dialog).getByRole('alert').textContent).toContain('non-guest');
  });

  it('Enter in the people filter neither saves the settings nor closes them', async () => {
    const recorded: RecordedRequest[] = [];
    mountAs(JORDAN_ID, recorded);
    const dialog = await openEngineeringSettings();
    await userEvent.click(await within(dialog).findByLabelText('Space Name'));
    await userEvent.paste(' Core');
    await userEvent.type(within(dialog).getByLabelText('Filter people to add'), 'Dav{Enter}');
    expect(dialog.isConnected).toBe(true);
    expect(recorded.filter((r) => r.method === 'PATCH')).toHaveLength(0);
  });

  it('keeps the focus in the list when the used button goes away with its row', async () => {
    mountAs(JORDAN_ID, []);
    const dialog = await openEngineeringSettings();
    await within(dialog).findByText('Add a member');
    await addPerson(dialog, 'David Kim', 'Manager');
    await within(dialog).findByRole('button', { name: 'Remove David Kim' });
    await waitFor(() => expect(document.activeElement?.textContent).toMatch(/^Members \(/));
  });
});
