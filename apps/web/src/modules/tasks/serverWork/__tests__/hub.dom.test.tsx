import { expectAbsent } from '../../../../test/expectAbsent';
import { ProfileRolesSection } from '../../workTeams/ui/ProfileRolesSection';
import { afterEach, expect, it } from 'bun:test';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccessProvider } from '../../../../api/AccessProvider';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import { API_ONLY, scriptedRuntime } from '../../../../auth/__tests__/fakeServer';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { PersonalWorkDates, CalendarSource } from '../CalendarSource';
import { ServerContextPage } from '../ServerContextPage';
import { ServerAgenda, ServerDashboard, ServerDocs } from '../ServerHub';

afterEach(() => resetAllStores());

it('keeps project documents, dates and Base drilldown scoped and read-only', async () => {
  window.history.replaceState(null, '', '/tasks?project=p');
  const now = new Date();
  const ym = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const focus = 'focusKind=project&focusId=p';
  const page = (data: unknown[]) => () => Response.json({ data, nextCursor: null });
  const { runtime, calls } = scriptedRuntime({
    'GET /v1/me/work-calendars/project/p': () => Response.json({ enabled: false }),
    'GET /v1/work-contexts/project/p/documents': page([{ id: 'doc', title: 'Launch brief', canUnlink: true }]),
    [`GET /v1/work-calendar-markers?fromOn=${ym}-01&toOn=${ym}-${end}&${focus}`]:
      page([{ dateOn: ym + '-18', title: 'Publish artwork', markerKind: 'publish', itemId: 'a', hasOpenAccess: true }]),
    [`GET /v1/base/sources/work/items?${focus}&fields=id%2Ckey%2Ctitle%2Cstatus%2Cpriority%2Cteam%2Ctype%2CisBlocked`]:
      page([{ id: 'a', title: 'Artwork', key: 'P-1', status: 'done' }, { id: 'b', title: 'Proofread', key: 'P-2', status: 'todo' }]),
  }, { migrated: ['tasks'] });
  runtime.setCapabilities(['tasks']);
  const props = { id: 'p', kind: 'project' as const, version: 1, readOnly: true };
  render(<RuntimeProvider runtime={runtime}>
    <AccessProvider config={API_ONLY} capabilities={['tasks']} migrated={['tasks']}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <ServerDocs {...props} /><ServerAgenda {...props} /><ServerDashboard {...props} />
      </AchillesProvider>
    </AccessProvider>
  </RuntimeProvider>);
  expect(await screen.findByText('Launch brief')).toBeTruthy();
  expectAbsent(screen.queryByRole('button', { name: /Unlink/ }));
  expect(await screen.findByText('Publish artwork')).toBeTruthy();
  expect(await screen.findByText('Proofread')).toBeTruthy();
  // Statuses read as words and follow the workflow, whatever order the rows arrive in.
  const bars = screen.getAllByRole('button', { name: /^(To do|Done) \d+$/ }).map((bar) => bar.textContent);
  expect(bars).toEqual(['To do1', 'Done1']);
  fireEvent.click(screen.getByText('Done'));
  expectAbsent(screen.queryByText('Proofread'));
  fireEvent.click(screen.getByText('Artwork'));
  await waitFor(() => expect(window.location.search).toBe('?item=a'));
  expect(calls.filter(call => !call.key.startsWith('GET '))).toEqual([]);
});

it('follows Work dates explicitly, removes them, and never creates a Calendar event', async () => {
  let enabled = false;
  const path = '/v1/me/work-calendars/item/a';
  const { runtime, calls } = scriptedRuntime({
    [`GET ${path}`]: () => Response.json({ enabled }),
    [`PUT ${path}`]: () => { enabled = true; return new Response(null, { status: 204 }); },
    [`DELETE ${path}`]: () => { enabled = false; return new Response(null, { status: 204 }); },
    'GET /v1/me/work-calendar-markers?fromOn=2027-06-15&toOn=2027-06-15': () => Response.json({
      data: enabled ? [{ dateOn: '2027-06-15', itemId: 'a', markerKind: 'deadline', title: 'Brief', hasOpenAccess: true }] : [],
      nextCursor: null,
    }),
  }, { migrated: ['tasks'] });
  runtime.setCapabilities(['tasks']);
  render(<RuntimeProvider runtime={runtime}>
    <AccessProvider config={API_ONLY} capabilities={['tasks']} migrated={['tasks']}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <CalendarSource kind="item" id="a" /><PersonalWorkDates dates={['2027-06-15']} />
      </AchillesProvider>
    </AccessProvider>
  </RuntimeProvider>);
  const control = screen.getByLabelText('Show in My calendar') as HTMLInputElement;
  await waitFor(() => expect(control.disabled).toBe(false));
  expect(control.checked).toBe(false);
  expectAbsent(screen.queryByText(/Due · Brief/));
  fireEvent.click(control);
  expect(await screen.findByText(/Due · Brief/)).toBeTruthy();
  await waitFor(() => expect(control.checked && !control.disabled).toBe(true));
  fireEvent.click(control);
  await waitFor(() => expect(!control.checked && !control.disabled).toBe(true));
  expectAbsent(screen.queryByText(/Due · Brief/));
  expect(calls.map(call => call.key).filter(key => !key.startsWith('GET '))).toEqual([`PUT ${path}`, `DELETE ${path}`]);
});

it('opens a visible role from People in the live project roster', async () => {
  window.history.replaceState(null, '', '/contacts');
  const { runtime } = scriptedRuntime({
    'GET /v1/work-people/u/roles': () => Response.json({ data: [], nextCursor: 'next' }),
    'GET /v1/work-people/u/roles?cursor=next': () => Response.json({ data: [{
      id: 'role', name: 'Price launch', roleLabel: 'Launch lead', contextType: 'project',
      contextId: 'p', teamId: 't', teamName: 'Marketing', responsibility: 'Plan campaign',
    }], nextCursor: null }),
  }, { migrated: ['tasks', 'contacts'] });
  runtime.setCapabilities(['tasks', 'contacts']);
  render(<RuntimeProvider runtime={runtime}>
    <AccessProvider config={API_ONLY} capabilities={['tasks', 'contacts']} migrated={['tasks', 'contacts']}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <ProfileRolesSection userId="u" />
      </AchillesProvider>
    </AccessProvider>
  </RuntimeProvider>);
  expect(await screen.findByText('Launch lead')).toBeTruthy();
  expect(screen.getByText('Marketing')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Open Price launch roster' }));
  await waitFor(() => expect(window.location.search).toBe('?project=p&tab=teams'));
});

it('hides link, pin and unlink document controls on active product docs for non-manager members', async () => {
  const snapshot = seedWorkspaceDataSource.loadInitialSnapshot();
  const member = snapshot.users.find((u) => u.orgRole === 'member')!;
  const owner = snapshot.users.find((u) => u.id !== member.id)!;
  const memberDataSource = {
    ...seedWorkspaceDataSource,
    loadInitialSnapshot: () => ({ ...snapshot, defaultUserId: member.id }),
  };
  const { runtime } = scriptedRuntime({
    'GET /v1/products/prod-1': () => Response.json({
      id: 'prod-1',
      name: 'Achilles',
      vision: '',
      audience: '',
      visibility: 'company',
      ownerId: owner.id,
      memberIds: [member.id],
      version: 1,
      isArchived: false,
    }),
    'GET /v1/work-contexts/product/prod-1/documents': () => Response.json({
      data: [{
        id: 'doc-1',
        contextKind: 'product',
        contextId: 'prod-1',
        assetId: 'a-1',
        revisionId: null,
        pinned: false,
        source: 'direct',
        viaFeature: false,
        isDirect: true,
        featureId: null,
        title: 'Product spec',
        canPin: false,
        canUnlink: false,
        contextVersion: null,
        createdAt: '2026-12-01T00:00:00.000Z',
      }],
      nextCursor: null,
    }),
  }, { migrated: ['tasks', 'workspace'] });
  runtime.setCapabilities(['tasks', 'workspace']);
  const noop = () => null;
  render(
    <RuntimeProvider runtime={runtime}>
      <AccessProvider config={API_ONLY} capabilities={['tasks', 'workspace']} migrated={['tasks', 'workspace']}>
        <AchillesProvider dataSource={memberDataSource}>
          <ServerContextPage kind="product" id="prod-1" tab="docs" Contexts={noop} Delivery={noop} Catalog={noop}>
            {null}
          </ServerContextPage>
        </AchillesProvider>
      </AccessProvider>
    </RuntimeProvider>,
  );
  expect(await screen.findByText('Product spec')).toBeTruthy();
  expectAbsent(screen.queryByRole('button', { name: 'Link document' }));
  expectAbsent(screen.queryByRole('button', { name: /Pin Product spec/ }));
  expectAbsent(screen.queryByRole('button', { name: /Unlink Product spec/ }));
});
