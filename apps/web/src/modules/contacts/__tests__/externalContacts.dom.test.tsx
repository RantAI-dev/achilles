// W1-8b acceptance: the External contacts tab requests, accepts, blocks and removes contacts through
// /v1/contacts/external, behind the real SessionGate, runtime and transport router.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SessionGate } from '../../../auth/SessionGate';
import { ME, scriptedRuntime, tick, type Route } from '../../../auth/__tests__/fakeServer';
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

function setup(extra: (rows: ExternalContact[]) => Record<string, Route> = () => ({})) {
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
        <ExternalContactsTab />
      </SessionGate>
    </QueryClientProvider>
  );
  return { rows, calls };
}

function row(email: string): Promise<HTMLElement> {
  return screen.findByRole('row', { name: new RegExp(email.replace('.', '\\.')) }, { timeout: 4000 });
}

async function buttons(email: string): Promise<string[]> {
  return within(await row(email))
    .queryAllByRole('button')
    .map((b) => b.textContent?.trim() ?? '')
    .sort();
}

afterEach(async () => {
  await tick(10);
});

describe('External contacts tab', () => {
  it('offers the actions each row allows', async () => {
    setup();
    expect(await buttons(INCOMING.email)).toEqual(['Accept', 'Block', 'Remove']);
    expect(await buttons(OUTGOING.email)).toEqual(['Remove']);
    expect(await buttons(ACCEPTED.email)).toEqual(['Block', 'Remove']);
    expect(await buttons(BLOCKED.email)).toEqual(['Remove']);
    expect(within(await row(ACCEPTED.email)).getByText('Acey Accepted')).toBeTruthy();
    expect(within(await row(ACCEPTED.email)).getByText(/Northwind/)).toBeTruthy();
  });

  it('sends a request and shows the pending row', async () => {
    const { calls } = setup((rows) => ({
      'POST /v1/contacts/external': (body) => {
        const created: ExternalContact = { id: 'c-new', direction: 'outgoing', status: 'pending', email: (body as { email: string }).email, contact: null, createdAt: AT, updatedAt: AT };
        rows.push(created);
        return Response.json(created, { status: 202 });
      },
    }));
    await row(INCOMING.email);
    await userEvent.type(screen.getByLabelText('Email address'), 'newbie@northwind.test');
    await userEvent.click(screen.getByRole('button', { name: 'Send request' }));
    expect(calls.find((c) => c.key === 'POST /v1/contacts/external')?.body).toEqual({ email: 'newbie@northwind.test' });
    expect(await buttons('newbie@northwind.test')).toEqual(['Remove']);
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
    expect(await buttons(INCOMING.email)).toEqual(['Block', 'Remove']);

    await userEvent.click(within(await row(ACCEPTED.email)).getByRole('button', { name: 'Block' }));
    await tick(50);
    expect(await buttons(ACCEPTED.email)).toEqual(['Remove']);

    await userEvent.click(within(await row(OUTGOING.email)).getByRole('button', { name: 'Remove' }));
    await tick(50);
    expect(screen.queryByRole('row', { name: /otto@northwind\.test/ })).toBeNull();
    expect(calls.map((c) => c.key)).toEqual(
      expect.arrayContaining(['POST /v1/contacts/external/c-in/accept', 'POST /v1/contacts/external/c-acc/block', 'DELETE /v1/contacts/external/c-out'])
    );
  });
});
