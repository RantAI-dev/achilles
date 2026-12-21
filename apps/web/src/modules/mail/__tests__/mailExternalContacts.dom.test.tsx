import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SessionGate } from '../../../auth/SessionGate';
import { ME, scriptedRuntime, tick } from '../../../auth/__tests__/fakeServer';
import { expectAbsent } from '../../../test/expectAbsent';
import { MailModule } from '../MailModule';

const AT = '2026-11-11T08:30:00.000Z';

const EXTERNAL_ROWS = [
  {
    id: 'c-acc',
    direction: 'outgoing',
    status: 'accepted',
    email: 'acey@northwind.test',
    contact: {
      userId: '0193b2c4-0000-7000-8000-00000000c002',
      displayName: 'Acey Accepted',
      email: 'acey@northwind.test',
      organizationName: 'Northwind',
    },
    createdAt: AT,
    updatedAt: AT,
  },
  {
    id: 'c-in',
    direction: 'incoming',
    status: 'pending',
    email: 'ina@northwind.test',
    contact: {
      userId: '0193b2c4-0000-7000-8000-00000000c001',
      displayName: 'Ina Incoming',
      email: 'ina@northwind.test',
      organizationName: 'Northwind',
    },
    createdAt: AT,
    updatedAt: AT,
  },
  {
    id: 'c-blk',
    direction: 'incoming',
    status: 'blocked',
    email: 'bo@northwind.test',
    contact: null,
    createdAt: AT,
    updatedAt: AT,
  },
];

function mountMail(opts: { role: 'member' | 'guest'; capabilities: string[] }) {
  const me = {
    ...ME,
    organization: { ...ME.organization, role: opts.role },
    capabilities: opts.capabilities,
  };
  const { runtime, calls } = scriptedRuntime(
    {
      'GET /v1/auth/me': () => Response.json(me),
      'GET /v1/contacts/external?limit=200': () =>
        Response.json({ data: EXTERNAL_ROWS, nextCursor: null }),
      'GET /v1/contacts/directory?limit=200': () =>
        Response.json({ data: [], nextCursor: null }),
      'GET /v1/teams?limit=200': () => Response.json({ data: [], nextCursor: null }),
    },
    { migrated: ['admin', 'admin.users', 'admin.teams', 'teams', 'contacts', 'mail'] }
  );

  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/mail', search: '' }}>
        <MailModule />
      </SessionGate>
    </QueryClientProvider>
  );
  return { calls };
}

afterEach(async () => {
  await tick(10);
});

describe('MailModule external contacts autocomplete', () => {
  it('shows only accepted external contacts from the API for non-guests with contacts access', async () => {
    const { calls } = mountMail({ role: 'member', capabilities: ['mail', 'contacts'] });

    await waitFor(() =>
      expect(calls.some((c) => c.key === 'GET /v1/contacts/external?limit=200')).toBe(true)
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Compose' }));
    const toInput = screen.getByPlaceholderText('Recipient email or search Contacts...');
    await userEvent.click(toInput);

    expect(await screen.findByText('Acey Accepted')).toBeTruthy();
    expect(screen.getByText(/acey@northwind\.test · Northwind/)).toBeTruthy();
    expectAbsent(screen.queryByText('Ina Incoming'));
    expectAbsent(screen.queryByText(/bo@northwind\.test/));
  });

  it('does not fetch external contacts for guests even when contacts capability is present', async () => {
    const { calls } = mountMail({ role: 'guest', capabilities: ['mail', 'contacts'] });

    await userEvent.click(await screen.findByRole('button', { name: 'Compose' }));
    const toInput = screen.getByPlaceholderText('Recipient email or search Contacts...');
    await userEvent.click(toInput);
    await tick(30);

    expect(calls.some((c) => c.key === 'GET /v1/contacts/external?limit=200')).toBe(false);
    expectAbsent(screen.queryByText('Acey Accepted'));
  });

  it('does not fetch external contacts when contacts capability is absent', async () => {
    const { calls } = mountMail({ role: 'member', capabilities: ['mail'] });

    await userEvent.click(await screen.findByRole('button', { name: 'Compose' }));
    await tick(30);

    expect(calls.some((c) => c.key === 'GET /v1/contacts/external?limit=200')).toBe(false);
  });
});
