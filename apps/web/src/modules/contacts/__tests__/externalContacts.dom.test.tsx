// W1-8b acceptance: the External contacts tab requests, accepts, blocks and removes contacts through
// /v1/contacts/external, behind the real SessionGate, runtime and transport router.
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SessionGate } from '../../../auth/SessionGate';
import { ME, scriptedRuntime, tick, type Route } from '../../../auth/__tests__/fakeServer';
import { expectAbsent } from '../../../test/expectAbsent';
import { AddExternalContact } from '../AddExternalContact';
import { ExternalContactsTab } from '../ExternalContactsTab';

interface ExternalContact {
  id: string;
  direction: 'incoming' | 'outgoing';
  status: 'pending' | 'accepted' | 'blocked';
  email: string;
  contact: { userId: string; displayName: string; email: string; organizationName: string } | null;
  createdAt: string;
  updatedAt: string;
}

const AT = '2026-11-11T08:30:00.000Z';
const person = (n: number, email: string, name: string) => ({ userId: `0193b2c4-0000-7000-8000-00000000c00${n}`, displayName: name, email, organizationName: 'Northwind' });
const INCOMING: ExternalContact = { id: 'c-in', direction: 'incoming', status: 'pending', email: 'ina@northwind.test', contact: person(1, 'ina@northwind.test', 'Ina Incoming'), createdAt: AT, updatedAt: AT };
const OUTGOING: ExternalContact = { id: 'c-out', direction: 'outgoing', status: 'pending', email: 'otto@northwind.test', contact: null, createdAt: AT, updatedAt: AT };
const ACCEPTED: ExternalContact = { id: 'c-acc', direction: 'outgoing', status: 'accepted', email: 'acey@northwind.test', contact: person(2, 'acey@northwind.test', 'Acey Accepted'), createdAt: AT, updatedAt: AT };
const BLOCKED: ExternalContact = { id: 'c-blk', direction: 'incoming', status: 'blocked', email: 'bo@northwind.test', contact: null, createdAt: AT, updatedAt: AT };

function SearchableTab() {
  const [search, setSearch] = useState('');
  return (
    <>
      <input aria-label="Filter" value={search} onChange={(e) => setSearch(e.target.value)} />
      <ExternalContactsTab search={search} />
    </>
  );
}

function setup(extra: (rows: ExternalContact[]) => Record<string, Route> = () => ({}), searchable = false) {
  const rows: ExternalContact[] = [INCOMING, OUTGOING, ACCEPTED, BLOCKED].map((r) => ({ ...r }));
  const me = { ...ME, organization: { ...ME.organization, role: 'member' as const }, capabilities: ['admin', 'contacts'] };
  const { runtime, calls } = scriptedRuntime(
    {
      'GET /v1/auth/me': () => Response.json(me),
      'GET /v1/contacts/external?limit=200': () => Response.json({ data: rows, nextCursor: null }),
      'GET /v1/contacts/directory?limit=200': () => Response.json({ data: [], nextCursor: null }),
      'GET /v1/teams?limit=200': () => Response.json({ data: [], nextCursor: null }),
      ...extra(rows),
    },
    { migrated: ['admin', 'admin.users', 'admin.teams', 'teams', 'contacts'] }
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/contacts', search: '' }}>
        <AddExternalContact />
        {searchable ? <SearchableTab /> : <ExternalContactsTab />}
      </SessionGate>
    </QueryClientProvider>
  );
  return { rows, calls };
}

function row(email: string): Promise<HTMLElement> {
  return screen.findByRole('listitem', { name: new RegExp(email.replace('.', '\\.')) }, { timeout: 4000 });
}

/** The group a row sits in: Wants to connect, Connected, Invited or Blocked. */
async function groupOf(email: string): Promise<string | null> {
  const list = (await row(email)).closest('[role="list"]');
  const heading = list?.getAttribute('aria-labelledby');
  return heading ? (document.getElementById(heading)?.textContent ?? null) : null;
}

/** What a row offers: its round buttons plus the items of its ⋯ menu. */
async function actions(email: string): Promise<string[]> {
  const r = await row(email);
  const buttons = within(r).queryAllByRole('button').filter((b) => !/^More for /.test(b.getAttribute('aria-label') ?? ''));
  const named = buttons.map((b) => b.getAttribute('aria-label') ?? '');
  await userEvent.click(within(r).getByRole('button', { name: /^More for / }));
  const items = (await screen.findAllByRole('menuitem')).map((m) => m.textContent?.trim() ?? '');
  await userEvent.keyboard('{Escape}');
  await tick(20);
  return [...named, ...items].sort();
}

async function choose(email: string, item: string) {
  await userEvent.click(within(await row(email)).getByRole('button', { name: /^More for / }));
  await userEvent.click(await screen.findByRole('menuitem', { name: item }));
}

afterEach(async () => {
  await tick(10);
});

describe('External contacts tab', () => {
  it('groups the contacts and offers the actions each row allows', async () => {
    setup();
    expect(await groupOf(INCOMING.email)).toBe('Wants to connect');
    expect(await groupOf(ACCEPTED.email)).toBe('Connected');
    expect(await groupOf(OUTGOING.email)).toBe('Invited');
    expect(await groupOf(BLOCKED.email)).toBe('Blocked');
    expect(await actions(INCOMING.email)).toEqual(['Accept', 'Block', 'Decline']);
    expect(await actions(OUTGOING.email)).toEqual(['Cancel invite']);
    expect(await actions(ACCEPTED.email)).toEqual(['Block', 'Remove']);
    expect(await actions(BLOCKED.email)).toEqual(['Remove']);
    expect(within(await row(ACCEPTED.email)).getByText('Acey Accepted')).toBeTruthy();
    expect(within(await row(ACCEPTED.email)).getByText(/Northwind/)).toBeTruthy();
  });

  it('sends a request from Add contact and shows the invited row', async () => {
    const { calls } = setup((rows) => ({
      'POST /v1/contacts/external': (body) => {
        const created: ExternalContact = { id: 'c-new', direction: 'outgoing', status: 'pending', email: (body as { email: string }).email, contact: null, createdAt: AT, updatedAt: AT };
        rows.push(created);
        return Response.json(created, { status: 202 });
      },
    }));
    await row(INCOMING.email);
    await userEvent.click(screen.getByRole('button', { name: 'Add contact' }));
    await userEvent.type(await screen.findByLabelText('Email address'), 'newbie@northwind.test');
    await userEvent.click(screen.getByRole('button', { name: 'Send request' }));
    expect(calls.find((c) => c.key === 'POST /v1/contacts/external')?.body).toEqual({ email: 'newbie@northwind.test' });
    expect(await groupOf('newbie@northwind.test')).toBe('Invited');
  });

  it('accepts, blocks and removes through the API', async () => {
    const { calls } = setup((rows) => ({
      'POST /v1/contacts/external/c-in/accept': () => {
        rows[0].status = 'accepted';
        return Response.json(rows[0]);
      },
      'POST /v1/contacts/external/c-acc/block': () => {
        rows[2].status = 'blocked';
        return Response.json(rows[2]);
      },
      'DELETE /v1/contacts/external/c-out': () => {
        rows.splice(1, 1);
        return new Response(null, { status: 204 });
      },
    }));
    await userEvent.click(within(await row(INCOMING.email)).getByRole('button', { name: 'Accept' }));
    await tick(50);
    expect(await groupOf(INCOMING.email)).toBe('Connected');

    await choose(ACCEPTED.email, 'Block');
    await tick(50);
    expect(await groupOf(ACCEPTED.email)).toBe('Blocked');

    await choose(OUTGOING.email, 'Cancel invite');
    await tick(50);
    expectAbsent(screen.queryByRole('listitem', { name: /otto@northwind\.test/ }));
    expect(calls.map((c) => c.key)).toEqual(
      expect.arrayContaining(['POST /v1/contacts/external/c-in/accept', 'POST /v1/contacts/external/c-acc/block', 'DELETE /v1/contacts/external/c-out'])
    );
  });

  it('blocks an incoming request from its ⋯ menu and keeps focus in the list', async () => {
    const { calls } = setup((rows) => ({
      'POST /v1/contacts/external/c-in/block': () => {
        rows[0].status = 'blocked';
        return Response.json(rows[0]);
      },
    }));
    await choose(INCOMING.email, 'Block');
    await tick(80);
    expect(calls.map((c) => c.key)).toContain('POST /v1/contacts/external/c-in/block');
    expect(await groupOf(INCOMING.email)).toBe('Blocked');
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.closest('[data-bucket], [tabindex="-1"]')).not.toBeNull();
  });

  it('moves focus on after cancelling an invite', async () => {
    setup((rows) => ({
      'DELETE /v1/contacts/external/c-out': () => {
        rows.splice(1, 1);
        return new Response(null, { status: 204 });
      },
    }));
    await choose(OUTGOING.email, 'Cancel invite');
    await tick(80);
    expectAbsent(screen.queryByRole('listitem', { name: /otto@northwind\.test/ }));
    expect(document.activeElement).not.toBe(document.body);
  });

  it('does not steal focus from the search box after cancelling the only visible invite', async () => {
    setup(
      (rows) => ({
        'DELETE /v1/contacts/external/c-out': () => {
          rows.splice(1, 1);
          return new Response(null, { status: 204 });
        },
      }),
      true
    );
    const filter = (await screen.findByLabelText('Filter')) as HTMLInputElement;
    await userEvent.type(filter, 'otto');
    await row(OUTGOING.email);
    await choose(OUTGOING.email, 'Cancel invite');
    await tick(80);
    expect(screen.queryByText(/No external contacts match/) === null).toBe(false);
    expect(document.activeElement).not.toBe(document.body);
    await userEvent.click(filter);
    await userEvent.keyboard('{Backspace}{Backspace}');
    await tick(50);
    expect(filter.value).toBe('ot');
    expect(document.activeElement).toBe(filter);
  });
});
