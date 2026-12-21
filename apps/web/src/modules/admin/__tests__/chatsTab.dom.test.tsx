// W2-11: the Admin Chats tab lists channels per state through /v1/admin/conversations and acts on them
// through the admin routes, behind the real SessionGate, runtime and transport router (api door, key admin.chats).
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SessionGate } from '../../../auth/SessionGate';
import { envelope, ME, scriptedRuntime, tick, type Route } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { expectAbsent } from '../../../test/expectAbsent';
import { ChatsTab } from '../ChatsTab';
import { eligibleOwnerChoices } from '../AssignOwnerDialog';

const AT = '2026-12-04T08:30:00.000Z';
const SELF = ME.user.id;
const GRACE = '0193b2c4-0000-7000-8000-0000000000a1';
const ALAN = '0193b2c4-0000-7000-8000-0000000000a2';
const GUEST = '0193b2c4-0000-7000-8000-0000000000a3';

interface Row {
  id: string; name: string | null; state: 'orphaned' | 'archived' | 'dissolved'; memberCount: number;
  ownerId: string | null; isOrphaned: boolean; createdBy: string; createdAt: string;
  archivedAt: string | null; archivedBy: string | null; dissolvedAt: string | null; dissolvedBy: string | null;
}

function row(over: Partial<Row> & { id: string }): Row {
  return {
    name: 'Ops', state: 'orphaned', memberCount: 0, ownerId: null, isOrphaned: true, createdBy: GRACE,
    createdAt: AT, archivedAt: null, archivedBy: null, dissolvedAt: null, dissolvedBy: null, ...over,
  };
}

const USERS = [
  { id: SELF, email: 'ada@example.test', displayName: 'Ada Lovelace', role: 'owner', status: 'active', managerId: null, createdAt: AT },
  { id: GRACE, email: 'grace@example.test', displayName: 'Grace Hopper', role: 'member', status: 'active', managerId: null, createdAt: AT },
  { id: ALAN, email: 'alan@example.test', displayName: 'Alan Turing', role: 'admin', status: 'active', managerId: null, createdAt: AT },
  { id: GUEST, email: 'guest@example.test', displayName: 'Gail Guest', role: 'guest', status: 'active', managerId: null, createdAt: AT },
];

function setup(opts: { pages?: Partial<Record<'orphaned' | 'archived' | 'dissolved', { data: Row[]; nextCursor: string | null }>>; extra?: Record<string, Route> } = {}) {
  const pages = opts.pages ?? {};
  const empty = { data: [], nextCursor: null };
  const me = { ...ME, organization: { ...ME.organization, role: 'owner' as const }, capabilities: ['admin', 'admin.chats', 'admin.users'] };
  const { runtime, calls } = scriptedRuntime(
    {
      'GET /v1/auth/me': () => Response.json(me),
      'GET /v1/admin/users?limit=200': () => Response.json({ data: USERS, nextCursor: null }),
      'GET /v1/admin/conversations?state=orphaned&limit=50': () => Response.json(pages.orphaned ?? empty),
      'GET /v1/admin/conversations?state=archived&limit=50': () => Response.json(pages.archived ?? empty),
      'GET /v1/admin/conversations?state=dissolved&limit=50': () => Response.json(pages.dissolved ?? empty),
      ...opts.extra,
    },
    { migrated: ['admin', 'admin.chats', 'admin.users'] }
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TooltipProvider>
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/admin', search: '' }}>
          <ChatsTab />
        </SessionGate>
      </TooltipProvider>
    </QueryClientProvider>
  );
  return { calls };
}

afterEach(async () => {
  cleanup();
  await tick(10);
});

describe('Admin Chats tab: filters and rows', () => {
  it('shows the orphaned filter first, and switching filters fetches that state', async () => {
    const user = userEvent.setup();
    const { calls } = setup({
      pages: {
        orphaned: { data: [row({ id: 'o1', name: 'Launch' })], nextCursor: null },
        archived: { data: [row({ id: 'a1', name: 'Old Room', state: 'archived', isOrphaned: false, ownerId: ALAN, archivedAt: AT })], nextCursor: null },
      },
    });
    expect(await screen.findByRole('cell', { name: 'Launch' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Archived' }));
    expect(await screen.findByRole('cell', { name: 'Old Room' })).toBeTruthy();
    expect(calls.some((c) => c.key === 'GET /v1/admin/conversations?state=archived&limit=50')).toBe(true);
  });

  it('shows the empty state when a filter has no channels', async () => {
    setup();
    expect(await screen.findByText(/No channel is orphaned/)).toBeTruthy();
  });

  it('loads the next page on Load more', async () => {
    const user = userEvent.setup();
    setup({
      pages: {
        orphaned: { data: [row({ id: 'o1', name: 'First' })], nextCursor: 'cur-2' },
        // The second page is served by the same route key, so the cursor URL is scripted here.
      },
      extra: {
        'GET /v1/admin/conversations?state=orphaned&limit=50&cursor=cur-2': () =>
          Response.json({ data: [row({ id: 'o2', name: 'Second' })], nextCursor: null }),
      },
    });
    expect(await screen.findByRole('cell', { name: 'First' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('cell', { name: 'Second' })).toBeTruthy();
  });
});

describe('Admin Chats tab: narrow table', () => {
  it('keeps the actions column pinned to the right edge, so it stays reachable while the table scrolls', async () => {
    setup({ pages: { orphaned: { data: [row({ id: 'o1', name: 'Launch' })], nextCursor: null } } });
    const launch = await screen.findByRole('row', { name: /Launch/ });
    const actions = within(launch).getByRole('button', { name: 'Assign owner' }).closest('td') as HTMLElement;
    expect(actions.className).toContain('sticky');
    expect(actions.className).toContain('right-0');
    const header = screen.getByRole('columnheader', { name: 'Actions' });
    expect(header.className).toContain('sticky');
    expect(header.className).toContain('right-0');
  });
});

describe('Admin Chats tab: row actions', () => {
  it('disables Unarchive on an orphaned archived row, and enables it on one with an owner', async () => {
    setup({
      pages: {
        archived: {
          data: [
            row({ id: 'a-orphan', name: 'Stuck', state: 'archived', isOrphaned: true, archivedAt: AT }),
            row({ id: 'a-ok', name: 'Fine', state: 'archived', isOrphaned: false, ownerId: ALAN, memberCount: 1, archivedAt: AT }),
          ],
          nextCursor: null,
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Archived' }));
    const stuck = await screen.findByRole('row', { name: /Stuck/ });
    const fine = await screen.findByRole('row', { name: /Fine/ });
    expect(within(stuck).getByRole('button', { name: 'Unarchive' }).hasAttribute('disabled')).toBe(true);
    expect(within(fine).getByRole('button', { name: 'Unarchive' }).hasAttribute('disabled')).toBe(false);
  });

  it('restores a dissolved row after confirmation', async () => {
    const user = userEvent.setup();
    const { calls } = setup({
      pages: { dissolved: { data: [row({ id: 'd1', name: 'Gone', state: 'dissolved', isOrphaned: true, archivedAt: AT, dissolvedAt: AT })], nextCursor: null } },
      extra: { 'POST /v1/admin/conversations/d1/restore': () => new Response(null, { status: 204 }) },
    });
    await user.click(await screen.findByRole('button', { name: 'Dissolved' }));
    await user.click(await screen.findByRole('button', { name: 'Restore' }));
    const dialog = await screen.findByRole('dialog', { name: 'Restore Gone?' });
    await user.click(within(dialog).getByRole('button', { name: 'Restore group' }));
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /v1/admin/conversations/d1/restore')).toBe(true));
  });

  it('assigns the caller by default, and assigns another member when picked', async () => {
    const user = userEvent.setup();
    const { calls } = setup({
      pages: { orphaned: { data: [row({ id: 'o1', name: 'Launch' })], nextCursor: null } },
      extra: { 'POST /v1/admin/conversations/o1/assign-owner': () => new Response(null, { status: 204 }) },
    });
    await user.click(await screen.findByRole('button', { name: 'Assign owner' }));
    const dialog = await screen.findByRole('dialog', { name: 'Assign an owner to Launch' });
    // The shared Select, not a native <select>.
    expectAbsent(dialog.querySelector('select'));
    const picker = within(dialog).getByRole('combobox', { name: 'New owner' });
    expect(picker.textContent).toContain('Assign to me');

    await user.click(picker);
    expectAbsent(screen.queryByRole('option', { name: 'Gail Guest' }));
    await user.click(await screen.findByRole('option', { name: 'Grace Hopper' }));
    expect(within(dialog).getByRole('combobox', { name: 'New owner' }).textContent).toContain('Grace Hopper');
    await user.click(within(dialog).getByRole('button', { name: 'Assign owner' }));
    await waitFor(() => expect(calls.find((c) => c.key === 'POST /v1/admin/conversations/o1/assign-owner')?.body).toEqual({ userId: GRACE }));
  });
});

describe('Admin Chats tab: assign-owner dialog per row', () => {
  it('preselects the caller again when the dialog opens for another row', async () => {
    const user = userEvent.setup();
    setup({
      pages: { orphaned: { data: [row({ id: 'o1', name: 'Launch' }), row({ id: 'o2', name: 'Payroll' })], nextCursor: null } },
    });
    const [first, second] = await screen.findAllByRole('button', { name: 'Assign owner' });
    await user.click(first);
    const dialog = await screen.findByRole('dialog', { name: 'Assign an owner to Launch' });
    await user.click(within(dialog).getByRole('combobox', { name: 'New owner' }));
    await user.click(await screen.findByRole('option', { name: 'Grace Hopper' }));
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));

    await user.click(second);
    const next = await screen.findByRole('dialog', { name: 'Assign an owner to Payroll' });
    expect(within(next).getByRole('combobox', { name: 'New owner' }).textContent).toContain('Assign to me');
  });
});

describe('Admin Chats picker: eligible owners', () => {
  it('keeps active non-guest members and puts the caller first', () => {
    const choices = eligibleOwnerChoices(USERS as never, SELF).map((u) => u.id);
    expect(choices[0]).toBe(SELF);
    expect(choices).toContain(GRACE);
    expect(choices).toContain(ALAN);
    expect(choices).not.toContain(GUEST);
  });
});
