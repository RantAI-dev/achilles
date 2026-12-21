import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'sonner';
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
const ACTIVE_USER: AdminUser = {
  id: '0193b2c4-0000-7000-8000-0000000000b1',
  email: 'grace@example.test',
  displayName: 'Grace Hopper',
  role: 'member',
  status: 'active',
  managerId: null,
  createdAt: AT,
};
const INVITED_USER: AdminUser = {
  id: '0193b2c4-0000-7000-8000-0000000000b2',
  email: 'katherine@example.test',
  displayName: 'Katherine Johnson',
  role: 'member',
  status: 'invited',
  managerId: null,
  createdAt: AT,
};
const DEACTIVATED_USER: AdminUser = {
  id: '0193b2c4-0000-7000-8000-0000000000b3',
  email: 'charles@example.test',
  displayName: 'Charles Babbage',
  role: 'guest',
  status: 'deactivated',
  managerId: null,
  createdAt: AT,
};

function self(): AdminUser {
  return {
    id: ME.user.id,
    email: ME.user.email,
    displayName: ME.user.displayName,
    role: 'owner',
    status: 'active',
    managerId: null,
    createdAt: AT,
  };
}

function setup(extra: Record<string, Route> = {}) {
  const users: AdminUser[] = [self(), ACTIVE_USER, INVITED_USER, DEACTIVATED_USER].map((u) => ({ ...u }));
  const me = { ...ME, organization: { ...ME.organization, role: 'owner' as const }, capabilities: ['admin', 'contacts'] };
  const { runtime, calls } = scriptedRuntime(
    {
      'GET /v1/auth/me': () => Response.json(me),
      'GET /v1/admin/users?limit=200': () => Response.json({ data: users, nextCursor: null }),
      'GET /v1/contacts/directory?limit=200': () => Response.json({ data: [], nextCursor: null }),
      'GET /v1/teams?limit=200': () => Response.json({ data: [], nextCursor: null }),
      ...extra,
    },
    { migrated: ['admin', 'admin.users', 'admin.teams', 'teams', 'contacts'] }
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/admin', search: '' }}>
        <UsersTab />
      </SessionGate>
      <Toaster />
    </QueryClientProvider>
  );
  return { calls };
}

async function row(name: string): Promise<HTMLElement> {
  return screen.findByRole('row', { name: new RegExp(name) }, { timeout: 4000 });
}

afterEach(async () => {
  await tick(10);
});

describe('Resend invite action in Admin Users', () => {
  it('shows Resend invite only on invited rows', async () => {
    setup();
    const invitedRow = await row('Katherine Johnson');
    expect(within(invitedRow).getByRole('button', { name: 'Resend invite' })).toBeTruthy();

    const activeRow = await row('Grace Hopper');
    expectAbsent(within(activeRow).queryByRole('button', { name: 'Resend invite' }));

    const deactivatedRow = await row('Charles Babbage');
    expectAbsent(within(deactivatedRow).queryByRole('button', { name: 'Resend invite' }));

    const selfRow = await row(ME.user.displayName);
    expectAbsent(within(selfRow).queryByRole('button', { name: 'Resend invite' }));
  });

  it('posts to resend-invite and shows a success toast', async () => {
    const { calls } = setup({
      [`POST /v1/admin/users/${INVITED_USER.id}/resend-invite`]: () => new Response(null, { status: 204 }),
    });
    const invitedRow = await row('Katherine Johnson');
    await userEvent.click(within(invitedRow).getByRole('button', { name: 'Resend invite' }));
    expect(calls.some((c) => c.key === `POST /v1/admin/users/${INVITED_USER.id}/resend-invite`)).toBe(true);
    expect(await screen.findByText(`Invite sent to ${INVITED_USER.email}`, {}, { timeout: 4000 })).toBeTruthy();
  });

  it('shows an error toast when the server rejects the resend', async () => {
    setup({
      [`POST /v1/admin/users/${INVITED_USER.id}/resend-invite`]: () =>
        envelope(429, 'rate_limited', { message: 'Too many requests. Try again later.' }),
    });
    const invitedRow = await row('Katherine Johnson');
    await userEvent.click(within(invitedRow).getByRole('button', { name: 'Resend invite' }));
    expect(await screen.findByText('Too many requests. Try again later.', {}, { timeout: 4000 })).toBeTruthy();
  });
});
