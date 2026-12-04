// W1-8b acceptance: the Admin Users tab manages people through /v1/admin/users, behind the real
// SessionGate, runtime and transport router (api door, server names admin and contacts).
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SessionGate } from '../../../auth/SessionGate';
import { envelope, ME, scriptedRuntime, tick, type Route } from '../../../auth/__tests__/fakeServer';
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
    expect(within(own).queryByRole('button', { name: 'Deactivate' })).toBeNull();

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

  it('sets a manager, and puts the old value back when the server refuses it', async () => {
    const { users, calls } = setup({
      extra: {
        [`PATCH /v1/admin/users/${GRACE.id}`]: (body) => {
          users[1].managerId = (body as { managerId: string | null }).managerId;
          return Response.json(users[1]);
        },
        [`PATCH /v1/admin/users/${ALAN.id}`]: () =>
          envelope(400, 'invalid_request', { message: 'The request is not valid.', errors: [{ field: '/managerId', code: 'cycle', message: 'That would make a reporting loop.' }] }),
      },
    });
    await userEvent.click(within(await row('Grace Hopper')).getByLabelText('Manager for Grace Hopper'));
    await userEvent.click(await screen.findByRole('option', { name: ALAN.displayName }));
    expect(calls.find((c) => c.key === `PATCH /v1/admin/users/${GRACE.id}`)?.body).toEqual({ managerId: ALAN.id });

    await userEvent.click(within(await row('Alan Turing')).getByLabelText('Manager for Alan Turing'));
    await userEvent.click(await screen.findByRole('option', { name: GRACE.displayName }));
    expect((await within(await row('Alan Turing')).findByRole('alert', {}, { timeout: 4000 })).textContent).toContain('That would make a reporting loop.');
    expect(within(await row('Alan Turing')).getByLabelText('Manager for Alan Turing').textContent).toContain('No manager');
  });
});
