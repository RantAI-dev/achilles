// W1-8b acceptance: the Admin Users tab manages people through /v1/admin/users, behind the real
// SessionGate, runtime and transport router (api door, server names admin and contacts).
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SessionGate } from '../../../auth/SessionGate';
import { envelope, ME, scriptedRuntime, tick, type Route } from '../../../auth/__tests__/fakeServer';
import { expectAbsent } from '../../../test/expectAbsent';
import { UsersTab } from '../UsersTab';

interface AdminUser {
  id: string;
  email: string;
  displayName: string;
  role: 'owner' | 'admin' | 'member' | 'guest';
  status: 'invited' | 'active' | 'deactivated';
  managerId: string | null;
  createdAt: string;
}

const AT = '2026-11-11T08:30:00.000Z';
const GRACE: AdminUser = { id: '0193b2c4-0000-7000-8000-0000000000a1', email: 'grace@example.test', displayName: 'Grace Hopper', role: 'member', status: 'active', managerId: null, createdAt: AT };
const ALAN: AdminUser = { id: '0193b2c4-0000-7000-8000-0000000000a2', email: 'alan@example.test', displayName: 'Alan Turing', role: 'admin', status: 'active', managerId: null, createdAt: AT };

function self(role: AdminUser['role']): AdminUser {
  return { id: ME.user.id, email: ME.user.email, displayName: ME.user.displayName, role, status: 'active', managerId: null, createdAt: AT };
}

function setup(opts: { role?: AdminUser['role']; extra?: Record<string, Route> } = {}) {
  const role = opts.role ?? 'owner';
  const users: AdminUser[] = [self(role), GRACE, ALAN].map((u) => ({ ...u }));
  const me = { ...ME, organization: { ...ME.organization, role }, capabilities: ['admin', 'contacts'] };
  const { runtime, calls } = scriptedRuntime(
    {
      'GET /v1/auth/me': () => Response.json(me),
      'GET /v1/admin/users?limit=200': () => Response.json({ data: users, nextCursor: null }),
      'GET /v1/contacts/directory?limit=200': () => Response.json({ data: [], nextCursor: null }),
      'GET /v1/teams?limit=200': () => Response.json({ data: [], nextCursor: null }),
      ...opts.extra,
    },
    { migrated: ['admin', 'admin.users', 'admin.teams', 'teams', 'contacts'] }
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/admin', search: '' }}>
        <UsersTab />
      </SessionGate>
    </QueryClientProvider>
  );
  return { users, calls };
}

async function row(name: string): Promise<HTMLElement> {
  return screen.findByRole('row', { name: new RegExp(name) }, { timeout: 4000 });
}

afterEach(async () => {
  await tick(10);
});

describe('Admin Users tab', () => {
  it('lists every user with email, role and status', async () => {
    setup();
    const grace = await row('Grace Hopper');
    expect(within(grace).getByText('grace@example.test')).toBeTruthy();
    expect(within(grace).getByText(/member/i)).toBeTruthy();
    expect(within(grace).getByText(/active/i)).toBeTruthy();
    expect(await row('Alan Turing')).toBeTruthy();
  });

  it('invites a user and shows the invited row', async () => {
    const { users, calls } = setup({
      extra: {
        'POST /v1/admin/users/invites': (body) => {
          const b = body as { email: string; displayName: string; role: AdminUser['role'] };
          const created: AdminUser = { id: '0193b2c4-0000-7000-8000-0000000000a3', email: b.email, displayName: b.displayName, role: b.role, status: 'invited', managerId: null, createdAt: AT };
          users.push(created);
          return Response.json(created, { status: 201 });
        },
      },
    });
    await row('Grace Hopper');
    await userEvent.click(screen.getByRole('button', { name: 'Invite user' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite user' });
    await userEvent.type(within(dialog).getByLabelText('Email'), 'katherine@example.test');
    await userEvent.type(within(dialog).getByLabelText('Display name'), 'Katherine Johnson');
    await userEvent.click(within(dialog).getByLabelText('Role'));
    await userEvent.click(await screen.findByRole('option', { name: 'Member' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send invite' }));
    expect(calls.find((c) => c.key === 'POST /v1/admin/users/invites')?.body).toEqual({
      email: 'katherine@example.test',
      displayName: 'Katherine Johnson',
      role: 'member',
    });
    const created = await row('Katherine Johnson');
    expect(within(created).getByText(/invited/i)).toBeTruthy();
  });

  it('shows each role with the same label the profile badge uses', async () => {
    setup();
    const selfRow = await row(ME.user.displayName);
    expect(within(selfRow).getByText('Owner')).toBeTruthy();
    expect(within(await row('Alan Turing')).getByText('Admin')).toBeTruthy();
    expect(within(await row('Grace Hopper')).getByText('Member')).toBeTruthy();
  });

  it('checks the invite form inline and sends nothing while a field is missing or malformed', async () => {
    const { calls } = setup();
    await row('Grace Hopper');
    await userEvent.click(screen.getByRole('button', { name: 'Invite user' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite user' });
    const form = dialog.querySelector('form') as HTMLFormElement;
    expect(form.noValidate).toBe(true);

    await userEvent.click(within(dialog).getByRole('button', { name: 'Send invite' }));
    expect(within(dialog).getByText('Enter an email address.')).toBeTruthy();
    expect(within(dialog).getByText('Enter a display name.')).toBeTruthy();

    await userEvent.type(within(dialog).getByLabelText('Email'), 'katherine');
    await userEvent.type(within(dialog).getByLabelText('Display name'), 'Katherine Johnson');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send invite' }));
    expect(within(dialog).getByText('Enter a valid email address, like name@company.com.')).toBeTruthy();
    expectAbsent(within(dialog).queryByText('Enter a display name.'));
    expect(calls.some((c) => c.key === 'POST /v1/admin/users/invites')).toBe(false);

    // Typing in the field clears its error.
    await userEvent.type(within(dialog).getByLabelText('Email'), '@example.test');
    expectAbsent(within(dialog).queryByText(/valid email address/));
  });

  it('rejects emails the browser type=email rule rejects and accepts a plain one', async () => {
    const { calls } = setup();
    await row('Grace Hopper');
    await userEvent.click(screen.getByRole('button', { name: 'Invite user' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite user' });
    const email = within(dialog).getByLabelText('Email');
    // The shape rule runs at submit on the state the change handler sets, so one change event leaves
    // the same state as typing, without one macrotask per keystroke.
    fireEvent.change(within(dialog).getByLabelText('Display name'), { target: { value: 'Katherine Johnson' } });

    for (const bad of ['a@-b.com', 'a@.com', 'a@b..c', 'a(b)@c.com']) {
      fireEvent.change(email, { target: { value: bad } });
      await userEvent.click(within(dialog).getByRole('button', { name: 'Send invite' }));
      expect(within(dialog).getByText('Enter a valid email address, like name@company.com.')).toBeTruthy();
    }
    expect(calls.some((c) => c.key === 'POST /v1/admin/users/invites')).toBe(false);

    fireEvent.change(email, { target: { value: 'name@company.com' } });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send invite' }));
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /v1/admin/users/invites')).toBe(true));
  });

  it('shows the server message when an invite is refused', async () => {
    setup({ extra: { 'POST /v1/admin/users/invites': () => envelope(409, 'conflict', { message: 'That address already belongs to someone.' }) } });
    await row('Grace Hopper');
    await userEvent.click(screen.getByRole('button', { name: 'Invite user' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite user' });
    await userEvent.type(within(dialog).getByLabelText('Email'), 'grace@example.test');
    await userEvent.type(within(dialog).getByLabelText('Display name'), 'Grace');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send invite' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('That address already belongs to someone.');
  });

  it('offers the owner role only to an owner', async () => {
    setup({ role: 'admin' });
    await row('Grace Hopper');
    await userEvent.click(screen.getByRole('button', { name: 'Invite user' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite user' });
    await userEvent.click(within(dialog).getByLabelText('Role'));
    const options = within(await screen.findByRole('listbox')).getAllByRole('option').map((o) => o.textContent?.trim() ?? '');
    expect(options.sort()).toEqual(['Admin', 'Guest', 'Member']);
  });

  it('deactivates and reactivates a user, and never offers Deactivate on your own row', async () => {
    const { users, calls } = setup({
      extra: {
        [`POST /v1/admin/users/${GRACE.id}/deactivate`]: () => {
          users[1].status = 'deactivated';
          return Response.json(users[1]);
        },
        [`POST /v1/admin/users/${GRACE.id}/reactivate`]: () => {
          users[1].status = 'active';
          return Response.json(users[1]);
        },
      },
    });
    const own = await row(ME.user.displayName);
    expectAbsent(within(own).queryByRole('button', { name: 'Deactivate' }));

    await userEvent.click(within(await row('Grace Hopper')).getByRole('button', { name: 'Deactivate' }));
    expect(calls.some((c) => c.key === `POST /v1/admin/users/${GRACE.id}/deactivate`)).toBe(true);
    const reactivate = await within(await row('Grace Hopper')).findByRole('button', { name: 'Reactivate' }, { timeout: 4000 });
    expect(within(await row('Grace Hopper')).getByText(/deactivated/i)).toBeTruthy();

    await userEvent.click(reactivate);
    expect(await within(await row('Grace Hopper')).findByRole('button', { name: 'Deactivate' }, { timeout: 4000 })).toBeTruthy();
  });

  it('issues a password reset and says so on the row', async () => {
    const { calls } = setup({ extra: { [`POST /v1/admin/users/${GRACE.id}/password-reset`]: () => new Response(null, { status: 204 }) } });
    await userEvent.click(within(await row('Grace Hopper')).getByRole('button', { name: 'Send password reset' }));
    expect(await within(await row('Grace Hopper')).findByText('Reset link issued', {}, { timeout: 4000 })).toBeTruthy();
    expect(calls.some((c) => c.key === `POST /v1/admin/users/${GRACE.id}/password-reset`)).toBe(true);
  });

  it('sets a manager, and offers no one who would close a loop', async () => {
    const { users, calls } = setup({
      extra: {
        [`PATCH /v1/admin/users/${GRACE.id}`]: (body) => {
          users[1].managerId = (body as { managerId: string | null }).managerId;
          return Response.json(users[1]);
        },
      },
    });
    await userEvent.click(within(await row('Grace Hopper')).getByLabelText('Manager for Grace Hopper'));
    await userEvent.click(await screen.findByRole('option', { name: ALAN.displayName }));
    expect(calls.find((c) => c.key === `PATCH /v1/admin/users/${GRACE.id}`)?.body).toEqual({ managerId: ALAN.id });

    // Grace reports to Alan now, so Grace is not offered as Alan's manager, and Alan is not offered to himself.
    await userEvent.click(within(await row('Alan Turing')).getByLabelText('Manager for Alan Turing'));
    await screen.findByRole('option', { name: 'No manager' });
    expectAbsent(screen.queryByRole('option', { name: GRACE.displayName }));
    expectAbsent(screen.queryByRole('option', { name: ALAN.displayName }));
  });

  it('shows the server refusal at the manager picker, and clears it when the manager changes', async () => {
    const { users } = setup({
      extra: {
        [`PATCH /v1/admin/users/${ALAN.id}`]: (body) => {
          const managerId = (body as { managerId: string | null }).managerId;
          // The client does not know Grace reports to Alan, so the server refuses the loop.
          if (managerId === GRACE.id) {
            return envelope(400, 'invalid_request', { message: 'The request is not valid.', errors: [{ field: '/managerId', code: 'cycle', message: 'That would make a reporting loop.' }] });
          }
          users[2].managerId = managerId;
          return Response.json(users[2]);
        },
      },
    });
    await userEvent.click(within(await row('Alan Turing')).getByLabelText('Manager for Alan Turing'));
    await userEvent.click(await screen.findByRole('option', { name: GRACE.displayName }));

    const alanRow = await row('Alan Turing');
    const alert = await within(alanRow).findByRole('alert', {}, { timeout: 4000 });
    expect(alert.textContent).toContain('That would make a reporting loop.');
    // It sits under the manager picker, not under the name.
    expect(alert.closest('td')?.contains(within(alanRow).getByLabelText('Manager for Alan Turing'))).toBe(true);
    expectAbsent(within(alanRow).getByText('Alan Turing').closest('td')?.querySelector('[role="alert"]'));
    // The refused value is not kept: the picker shows the old manager again.
    expect(within(alanRow).getByLabelText('Manager for Alan Turing').textContent).toContain('No manager');

    await userEvent.click(within(alanRow).getByLabelText('Manager for Alan Turing'));
    await userEvent.click(await screen.findByRole('option', { name: 'No manager' }));
    await waitFor(() => expectAbsent(within(alanRow).queryByRole('alert')));
  });
});
