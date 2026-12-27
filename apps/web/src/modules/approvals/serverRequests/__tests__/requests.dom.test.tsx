import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { scriptedRuntime, envelope, tick } from '../../../../auth/__tests__/fakeServer';
import { resetAllStores } from '../../../../store/resetRegistry';
import {
  ADA_ID,
  GRACE_ID,
  ME,
  PROJECT_Q4,
  TEAM_ENG,
  TEAM_MKT,
  baseRoutes,
  mountRequests,
  page,
  requestFixture,
  requestsTree,
} from './harness';

afterEach(async () => {
  cleanup();
  resetAllStores();
  window.history.replaceState(null, '', '/');
  await tick(5);
});

describe('ServerRequests list states and isolation', () => {
  it('shows a busy loading state, an empty state, and keeps decisions visible despite project focus', async () => {
    window.history.replaceState(null, '', `/tasks?project=${PROJECT_Q4}`);
    let resolve!: (response: Response) => void;
    const row = requestFixture({ id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4602', title: 'Unfocused launch fix', projectId: null });
    const routes: Record<string, (body: unknown) => Response | Promise<Response>> = {
      ...baseRoutes(),
      'GET /v1/requests?queue=inbox': () => new Promise<Response>((done) => { resolve = done; }),
      'GET /v1/requests?queue=approvals': () => page([]),
    };
    const { runtime, calls } = scriptedRuntime(routes, { migrated: ['approvals', 'tasks', 'contacts'] });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);

    expect(screen.getByRole('status', { name: 'Loading requests' })).toBeTruthy();
    await act(async () => {
      resolve(page([row]));
      await tick(5);
    });
    expect(await screen.findByText('Unfocused launch fix')).toBeTruthy();
    expect(screen.getByText('REQ-100')).toBeTruthy();
    expect(calls.some((call) => call.key.includes('projectId='))).toBe(false);

    fireEvent.click(screen.getByRole('tab', { name: 'Approvals' }));
    expect(await screen.findByText('No approval requests waiting for you.')).toBeTruthy();
  });

  it('recovers from a revoked list with Retry and clears stale detail on refusal', async () => {
    const routes: Record<string, (body: unknown) => Response | Promise<Response>> = {
      ...baseRoutes(),
      'GET /v1/requests?queue=inbox': () => page([requestFixture({ id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4603', title: 'Visible first' })]),
    };
    const { runtime, calls } = scriptedRuntime(routes, { migrated: ['approvals', 'tasks', 'contacts'] });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);
    fireEvent.click(await screen.findByRole('button', { name: /Visible first/ }));
    expect(await screen.findByRole('heading', { name: 'Visible first' })).toBeTruthy();

    routes['GET /v1/requests?queue=inbox'] = () => envelope(403, 'permission_denied');
    fireEvent.click(screen.getByRole('tab', { name: 'Submitted' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Inbox' }));
    expect(await screen.findByText('Access to these requests was removed.')).toBeTruthy();
    expectAbsent(screen.queryByRole('heading', { name: 'Visible first' }));

    routes['GET /v1/requests?queue=inbox'] = () => page([requestFixture({ id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4604', title: 'Back again' })]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Back again')).toBeTruthy();
    expect(calls.filter((call) => call.key === 'GET /v1/requests?queue=inbox').length).toBeGreaterThanOrEqual(2);
  });

  it('denies guest accounts without calling the request API', async () => {
    const guest = { ...ME, organization: { ...ME.organization, role: 'guest' as const } };
    const routes: Record<string, (body: unknown) => Response | Promise<Response>> = {
      ...baseRoutes(),
      'GET /v1/requests?queue=inbox': () => page([requestFixture()]),
    };
    const { runtime, calls } = scriptedRuntime(routes, { migrated: ['approvals', 'tasks', 'contacts'] });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime, { me: guest });
    expect(screen.getByText('External guest accounts do not have access to request workflows.')).toBeTruthy();
    expect(calls.some((call) => call.key.startsWith('GET /v1/requests'))).toBe(false);
  });

  it('renders only the scoped team queue in team intake and isolates switching teams', async () => {
    const teamA = requestFixture({
      id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4611',
      requestNumber: 'REQ-201',
      title: 'Engineering intake item',
      destinationTeamId: TEAM_ENG,
    });
    const teamB = requestFixture({
      id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4612',
      requestNumber: 'REQ-202',
      title: 'Marketing intake item',
      destinationTeamId: TEAM_MKT,
    });
    const routes: Record<string, (body: unknown) => Response | Promise<Response>> = {
      ...baseRoutes(),
      [`GET /v1/requests?queue=team&teamId=${TEAM_ENG}`]: () => page([teamA]),
      [`GET /v1/requests?queue=team&teamId=${TEAM_MKT}`]: () => page([teamB]),
    };
    const { runtime, calls } = scriptedRuntime(routes, { migrated: ['approvals', 'tasks', 'contacts'] });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    const setup = requestsTree(runtime, { teamId: TEAM_ENG });
    const view = setup.tree(TEAM_ENG);
    const rendered = render(view);

    expect(await screen.findByText('Engineering intake item')).toBeTruthy();
    expectAbsent(screen.queryByText('Marketing intake item'));
    expectAbsent(screen.queryByRole('tab', { name: 'Inbox' }));
    expect(screen.getByRole('heading', { name: 'Team inbox' })).toBeTruthy();
    expect(screen.getByText('Engineering', { selector: 'p' })).toBeTruthy();
    expect(calls.map((call) => call.key)).toContain(`GET /v1/requests?queue=team&teamId=${TEAM_ENG}`);
    expect(calls.map((call) => call.key)).not.toContain(`GET /v1/requests?queue=team&teamId=${TEAM_MKT}`);

    fireEvent.click(await screen.findByRole('button', { name: /Engineering intake item/ }));
    expect(await screen.findByRole('heading', { name: 'Engineering intake item' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }));
    expect(await screen.findByText('Engineering intake item')).toBeTruthy();

    await act(async () => {
      rendered.rerender(setup.tree(TEAM_MKT));
      await tick(10);
    });
    expect(await screen.findByText('Marketing intake item')).toBeTruthy();
    expectAbsent(screen.queryByText('Engineering intake item'));
    expect(screen.getByText('Marketing', { selector: 'p' })).toBeTruthy();
    await waitFor(() => expect(calls.map((call) => call.key)).toContain(`GET /v1/requests?queue=team&teamId=${TEAM_MKT}`));
  });

  it('keeps required inbox decisions visible for a reviewer even when the reporter is someone else', async () => {
    const item = requestFixture({
      id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4620',
      title: 'Approve laptop purchase',
      serviceId: 'purchase_equipment',
      reporterId: GRACE_ID,
      projectId: PROJECT_Q4,
      destinationTeamId: null,
      fulfillmentMode: 'work_item',
      steps: [{
        id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4621',
        revision: 1,
        name: 'Finance approval',
        approverId: ADA_ID,
        teamId: null,
        status: 'pending',
        decidedBy: null,
        decidedAt: null,
        reason: null,
      }],
    });
    const routes: Record<string, (body: unknown) => Response | Promise<Response>> = {
      ...baseRoutes(),
      'GET /v1/requests?queue=inbox': () => page([item]),
    };
    const { runtime } = scriptedRuntime(routes, { migrated: ['approvals', 'tasks', 'contacts'] });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);
    expect(await screen.findByText('Approve laptop purchase')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Approve laptop purchase/ }));
    expect(await screen.findByRole('button', { name: 'Approve request' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Request changes' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Decline request' })).toBeTruthy();
  });

  it('keeps loaded requests when Load more fails and retries with Try again', async () => {
    const first = requestFixture({
      id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4630',
      requestNumber: 'REQ-201',
      title: 'First loaded request',
    });
    const second = requestFixture({
      id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4631',
      requestNumber: 'REQ-202',
      title: 'Second loaded request',
    });
    let failSecond = true;
    const routes: Record<string, (body: unknown) => Response | Promise<Response>> = {
      ...baseRoutes(),
      'GET /v1/requests?queue=inbox': () => Response.json({ data: [first], nextCursor: 'cursor-2' }),
      'GET /v1/requests?queue=inbox&cursor=cursor-2': () =>
        failSecond ? envelope(500, 'internal') : page([second]),
    };
    const { runtime } = scriptedRuntime(routes, { migrated: ['approvals', 'tasks', 'contacts'] });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);

    expect(await screen.findByText('First loaded request')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(screen.getByText('First loaded request')).toBeTruthy();
    expect(screen.getByRole('alert')).toBeTruthy();

    failSecond = false;
    fireEvent.click(retry);
    expect(await screen.findByText('Second loaded request')).toBeTruthy();
    expect(screen.getByText('First loaded request')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Try again' }));
  });
});
