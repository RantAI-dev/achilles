// Spaces through the API hooks: who sees New Space, what a create sends and refuses, who gets
// the settings button, and what a settings save sends — as owner, team lead, plain member and
// a Space manager who is not an admin.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../../api/demoRuntime';
import { useAchilles } from '../../../../store/AchillesContext';
import {
  ALEX_ID,
  DAVID_ID,
  ENGINEERING_SPACE_ID,
  JORDAN_ID,
  MAYA_ID,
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

/** Mounts the Drive and becomes the persona, as the persona switcher would. */
function mountAs(personaId: string, recorded: RecordedRequest[], rewrite?: DemoRewrite) {
  const utils = mountDrive(driveRuntime(recorded, rewrite), { extra: <PersonaSwitcher /> });
  act(() => switchToUser!(personaId));
  return utils;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const settingsRequest = (r: RecordedRequest) =>
  r.method === 'GET' && r.path.startsWith('/v1/workspace/settings');

const patchRequest = (r: RecordedRequest) => r.method === 'PATCH' && r.path.includes('/spaces/');

async function openSpace(name: string | RegExp) {
  await userEvent.click(await screen.findByRole('button', { name }));
  return screen.findByRole('heading', { level: 1 });
}

describe('New Space visibility', () => {
  it('waits for the settings read, then shows for the owner', async () => {
    const recorded: RecordedRequest[] = [];
    const gate = deferred<unknown>();
    const rewrite: DemoRewrite = (req, body) =>
      req.method === 'GET' && req.path.startsWith('/v1/workspace/settings')
        ? gate.promise.then(() => body)
        : body;
    mountAs(ALEX_ID, recorded, rewrite);

    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryByRole('button', { name: 'New Space' }) === null).toBe(true);

    gate.resolve(null);
    await waitForRequest(recorded, settingsRequest);
    expect(await screen.findByRole('button', { name: 'New Space' })).toBeTruthy();
  });

  it('a plain member gets no New Space button under admins_and_leads', async () => {
    let answered = false;
    const note: DemoRewrite = (req, body) => {
      if (req.method === 'GET' && req.path.startsWith('/v1/workspace/settings')) answered = true;
      return body;
    };
    mountAs(DAVID_ID, [], note);
    await waitFor(() => expect(answered).toBe(true));
    await screen.findByRole('button', { name: 'Engineering' });
    expect(screen.queryByRole('button', { name: 'New Space' }) === null).toBe(true);
  });
});

describe('Create Space', () => {
  it('opens the new Space at once and invites members only for a private Space', async () => {
    const recorded: RecordedRequest[] = [];
    // After the create no Space read answers: the screen has only what the create returned.
    let created = false;
    const held: DemoRewrite = (req, body) => {
      if (req.method === 'POST' && req.path === '/v1/workspace/spaces') created = true;
      const spaceRead = req.method === 'GET' && req.path.startsWith('/v1/workspace/spaces');
      return created && spaceRead ? new Promise(() => {}) : body;
    };
    mountAs(ALEX_ID, recorded, held);
    await userEvent.click(await screen.findByRole('button', { name: 'New Space' }));
    const dialog = await screen.findByRole('dialog', { name: 'Create Space' });

    await userEvent.type(within(dialog).getByLabelText('Space Name'), 'Council Room');
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Space visibility' }));
    await userEvent.click(await screen.findByRole('option', { name: /Private/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: /Maya Patel/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create Space' }));

    expect(await screen.findByRole('heading', { level: 1, name: 'Council Room' })).toBeTruthy();
    expect(screen.queryByText('This Space is not available') === null).toBe(true);
    const post = await waitForRequest(recorded, (r) => r.method === 'POST' && r.path === '/v1/workspace/spaces');
    expect(post.body).toMatchObject({
      name: 'Council Room',
      visibility: 'private',
      managerIds: [ALEX_ID],
      memberIds: [MAYA_ID],
    });
  });

  it('a refused create stays open with the refusal at the members field', async () => {
    const recorded: RecordedRequest[] = [];
    mountAs(ALEX_ID, recorded);
    await userEvent.click(await screen.findByRole('button', { name: 'New Space' }));
    const dialog = await screen.findByRole('dialog', { name: 'Create Space' });

    await userEvent.type(within(dialog).getByLabelText('Space Name'), 'Guest Invite');
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Space visibility' }));
    await userEvent.click(await screen.findByRole('option', { name: /Private/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: /Taylor Scott/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create Space' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('non-guest');
    expect(within(dialog).getByLabelText('Space Name')).toHaveProperty('value', 'Guest Invite');
    expect(screen.queryByRole('heading', { level: 1, name: 'Guest Invite' }) === null).toBe(true);
  });

  it('cannot be closed while the create runs', async () => {
    const recorded: RecordedRequest[] = [];
    const gate = deferred<unknown>();
    const rewrite: DemoRewrite = (req, body) =>
      req.method === 'POST' && req.path === '/v1/workspace/spaces'
        ? gate.promise.then(() => body)
        : body;
    mountAs(ALEX_ID, recorded, rewrite);
    await userEvent.click(await screen.findByRole('button', { name: 'New Space' }));
    const dialog = await screen.findByRole('dialog', { name: 'Create Space' });
    await userEvent.type(within(dialog).getByLabelText('Space Name'), 'Slow Space');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create Space' }));
    await waitForRequest(recorded, (r) => r.method === 'POST');

    expect(within(dialog).getByRole('button', { name: 'Create Space' })).toHaveProperty('disabled', true);
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveProperty('disabled', true);
    expect(within(dialog).getByLabelText('Space Name')).toHaveProperty('disabled', true);
    await userEvent.keyboard('{Escape}');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close dialog' }));
    expect(screen.getByRole('dialog', { name: 'Create Space' })).toBeTruthy();

    gate.resolve(null);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Create Space' }) === null).toBe(true));
    expect(await screen.findByRole('heading', { level: 1, name: 'Slow Space' })).toBeTruthy();
  });

  it("a team lead's Owner Team choice is only their own team", async () => {
    const recorded: RecordedRequest[] = [];
    mountAs(JORDAN_ID, recorded);
    await userEvent.click(await screen.findByRole('button', { name: 'New Space' }));
    const dialog = await screen.findByRole('dialog', { name: 'Create Space' });
    await userEvent.click(within(dialog).getByRole('combobox', { name: /owner team/i }));
    expect(await screen.findByRole('option', { name: /Engineering/ })).toBeTruthy();
    expect(screen.queryByRole('option', { name: /Finance & Ops/ }) === null).toBe(true);
    expect(screen.queryByRole('option', { name: /Product & Design/ }) === null).toBe(true);
  });

  it('an owner is offered every team', async () => {
    const recorded: RecordedRequest[] = [];
    mountAs(ALEX_ID, recorded);
    await userEvent.click(await screen.findByRole('button', { name: 'New Space' }));
    const dialog = await screen.findByRole('dialog', { name: 'Create Space' });
    await userEvent.click(within(dialog).getByRole('combobox', { name: /owner team/i }));
    expect(await screen.findByRole('option', { name: /Finance & Ops/ })).toBeTruthy();
    expect(await screen.findByRole('option', { name: /Product & Design/ })).toBeTruthy();
  });
});

describe('Space settings button and save', () => {
  it('shows for the team lead who manages the Space', async () => {
    const recorded: RecordedRequest[] = [];
    mountAs(JORDAN_ID, recorded);
    await openSpace('Engineering');
    expect(await screen.findByRole('button', { name: 'Space settings' })).toBeTruthy();
  });

  it('is absent for a plain member of the same Space', async () => {
    const recorded: RecordedRequest[] = [];
    mountAs(DAVID_ID, recorded);
    await openSpace('Engineering');
    await waitForRequest(
      recorded,
      (r) => r.method === 'GET' && r.path.includes(`view=space`) && r.path.includes(ENGINEERING_SPACE_ID)
    );
    expect(screen.queryByRole('button', { name: 'Space settings' }) === null).toBe(true);
  });

  it('sends only the changed fields, and nothing when nothing changed', async () => {
    const recorded: RecordedRequest[] = [];
    mountAs(JORDAN_ID, recorded);
    await openSpace('Engineering');
    await userEvent.click(await screen.findByRole('button', { name: 'Space settings' }));
    const dialog = await screen.findByRole('dialog', { name: 'Space Settings' });
    const nameInput = await within(dialog).findByLabelText('Space Name');
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, 'Engineering Renamed');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));

    const patch = await waitForRequest(recorded, patchRequest);
    expect(patch.path).toContain(ENGINEERING_SPACE_ID);
    expect(patch.body).toEqual({ name: 'Engineering Renamed' });
    expect(await screen.findByRole('heading', { level: 1, name: 'Engineering Renamed' })).toBeTruthy();

    await userEvent.click(await screen.findByRole('button', { name: 'Space settings' }));
    const again = await screen.findByRole('dialog', { name: 'Space Settings' });
    await userEvent.click(within(again).getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Space Settings' }) === null).toBe(true));
    expect(recorded.filter(patchRequest)).toHaveLength(1);
  });
});

describe('a Space somebody else changes while its settings are open', () => {
  it('keeps what was typed, and Save does not undo the other change', async () => {
    const recorded: RecordedRequest[] = [];
    const client = new QueryClient();
    const detail = `/v1/workspace/spaces/${ENGINEERING_SPACE_ID}`;
    let elsewhere = {};
    const rewrite: DemoRewrite = (req, body) =>
      req.method === 'GET' && req.path === detail ? { ...(body as object), ...elsewhere } : body;
    mountDrive(driveRuntime(recorded, rewrite), { client, extra: <PersonaSwitcher /> });
    act(() => switchToUser!(JORDAN_ID));
    await openSpace('Engineering');
    await userEvent.click(await screen.findByRole('button', { name: 'Space settings' }));
    const dialog = await screen.findByRole('dialog', { name: 'Space Settings' });
    const name = await within(dialog).findByLabelText<HTMLInputElement>('Space Name');
    await waitFor(() => expect(name.value).toBe('Engineering'));
    await userEvent.click(name);
    await userEvent.paste(' Core');

    elsewhere = { description: 'Changed elsewhere', updatedAt: '2030-01-01T00:00:00.000Z' };
    const reads = recorded.filter((r) => r.path === detail).length;
    await act(() => client.invalidateQueries());
    await waitFor(() => expect(recorded.filter((r) => r.path === detail).length).toBeGreaterThan(reads));
    expect(name.value).toBe('Engineering Core');

    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));
    expect((await waitForRequest(recorded, patchRequest)).body).toEqual({ name: 'Engineering Core' });
  });
});

describe('a team lead who opens their Space to the company', () => {
  it('is told that they can no longer manage it, and then cannot', async () => {
    // Not the team's own default Space: that one changes from the team only.
    const created = await demoRuntime!.fetch('/v1/workspace/spaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Release Room',
        visibility: 'team',
        teamId: 'abba459e-8f2d-5ac3-900c-5b961a21b6ff',
      }),
    });
    expect(created.status).toBe(201);
    mountAs(JORDAN_ID, []);
    await openSpace('Release Room');
    await userEvent.click(await screen.findByRole('button', { name: 'Space settings' }));
    const dialog = await screen.findByRole('dialog', { name: 'Space Settings' });
    await userEvent.click(await within(dialog).findByRole('combobox', { name: 'Space visibility' }));
    await userEvent.click(await screen.findByRole('option', { name: /^Company/ }));
    expect(within(dialog).getByText(/The team lead can no longer manage it/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Space settings' })).toHaveLength(0));
  });
});

describe('leaving a private Space', () => {
  it('warns that members are removed, refuses the last-manager demotion, and closes on losing management', async () => {
    // Arrange, as the owner: a private Space whose only manager is Jordan, a plain member.
    const created = await demoRuntime!.fetch('/v1/workspace/spaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Jordan Council', visibility: 'private', managerIds: [JORDAN_ID] }),
    });
    expect(created.status).toBe(201);
    const council = (await created.json()) as { id: string };
    // The creator manages a new private Space too; without this Jordan is not the last one.
    const left = await demoRuntime!.fetch(
      `/v1/workspace/spaces/${council.id}/members/${ALEX_ID}`,
      { method: 'DELETE' }
    );
    expect(left.status).toBe(204);

    const recorded: RecordedRequest[] = [];
    mountAs(JORDAN_ID, recorded);
    await openSpace('Jordan Council');
    await userEvent.click(await screen.findByRole('button', { name: 'Space settings' }));
    const dialog = await screen.findByRole('dialog', { name: 'Space Settings' });
    await within(dialog).findByText(/Jordan Lee/);

    // The last manager cannot hand the role down.
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Role for Jordan Lee' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Member' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'Add another manager before you remove the last one.'
    );

    // Leaving Private says the members go, then the save ends Jordan's management.
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Space visibility' }));
    await userEvent.click(await screen.findByRole('option', { name: /Company/ }));
    expect(within(dialog).getByText(/removes every member listed below, managers too/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Space Settings' }) === null).toBe(true));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Space settings' }) === null).toBe(true)
    );
    expect(await screen.findByRole('heading', { level: 1, name: 'Jordan Council' })).toBeTruthy();
    const patch = await waitForRequest(recorded, patchRequest);
    expect(patch.body).toEqual({ visibility: 'company' });

    const members = await demoRuntime!.fetch(`/v1/workspace/spaces/${council.id}/members`);
    expect(((await members.json()) as { data: unknown[] }).data).toEqual([]);
  });

  it('offers Team only to someone who has a team to name', async () => {
    const created = await demoRuntime!.fetch('/v1/workspace/spaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'David Council', visibility: 'private', managerIds: [DAVID_ID] }),
    });
    expect(created.status).toBe(201);
    mountAs(DAVID_ID, []);
    await openSpace('David Council');
    await userEvent.click(await screen.findByRole('button', { name: 'Space settings' }));
    const dialog = await screen.findByRole('dialog', { name: 'Space Settings' });
    await userEvent.click(await within(dialog).findByRole('combobox', { name: 'Space visibility' }));
    await screen.findByRole('option', { name: /^Company/ });
    expect(screen.queryAllByRole('option', { name: /^Team/ })).toHaveLength(0);
  });

  it('does not follow the viewer to another Space', async () => {
    let select: (id: string | null) => void = () => {};
    const Probe = () => {
      select = useAchilles().setSelectedSpaceId;
      return <PersonaSwitcher />;
    };
    mountDrive(driveRuntime([]), { extra: <Probe /> });
    await openSpace('Engineering');
    await userEvent.click(await screen.findByRole('button', { name: 'Space settings' }));
    await screen.findByRole('dialog', { name: 'Space Settings' });
    // Straight to another Space the viewer manages too, as a link elsewhere on the page would.
    act(() => select('7a1e0000-0000-4000-8000-000000000001'));
    await screen.findByRole('heading', { level: 1, name: 'Company handbook' });
    await screen.findByRole('button', { name: 'Space settings' });
    expect(screen.queryAllByRole('dialog')).toHaveLength(0);
  });

  it('closes when the viewer gives up their own manager role, and the settings button goes', async () => {
    const created = await demoRuntime!.fetch('/v1/workspace/spaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Shared Council', visibility: 'private', managerIds: [JORDAN_ID] }),
    });
    expect(created.status).toBe(201);
    mountAs(JORDAN_ID, []);
    await openSpace('Shared Council');
    await userEvent.click(await screen.findByRole('button', { name: 'Space settings' }));
    const dialog = await screen.findByRole('dialog', { name: 'Space Settings' });
    await userEvent.click(await within(dialog).findByRole('combobox', { name: 'Role for Jordan Lee' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Member' }));

    await waitFor(() => expect(dialog.isConnected).toBe(false));
    expect(screen.queryAllByRole('button', { name: 'Space settings' })).toHaveLength(0);
    expect(screen.getByRole('heading', { level: 1, name: 'Shared Council' })).toBeTruthy();
  });
});
