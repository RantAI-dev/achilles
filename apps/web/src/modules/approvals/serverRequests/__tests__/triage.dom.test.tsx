import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { envelope, scriptedRuntime, tick } from '../../../../auth/__tests__/fakeServer';
import { resetAllStores } from '../../../../store/resetRegistry';
import type { ServerDestination } from '../../../tasks/serverWork/contract';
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
  scriptedRuntimeWithHeaders,
} from './harness';

afterEach(async () => {
  cleanup();
  resetAllStores();
  await tick(5);
});

async function pick(user: ReturnType<typeof userEvent.setup>, label: string, option: string) {
  await user.click(screen.getByRole('combobox', { name: label }));
  await user.click(await screen.findByRole('option', { name: option }));
}

describe('ServerRequests work request triage', () => {
  it('accepts with project, assignee and priority, then opens the visible result item', async () => {
    const pending = requestFixture({
      id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4801',
      title: 'Ship launch checklist',
      destinationTeamId: TEAM_ENG,
    });
    const accepted = {
      ...pending,
      decisionStatus: 'approved',
      fulfillmentStatus: 'in_progress',
      reviewerId: ADA_ID,
      projectId: PROJECT_Q4,
      priority: 'high',
      resultItemId: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4899',
      resultItemKey: 'Q4L-42',
      hasResultAccess: true,
      version: 2,
    };
    const routes: Record<string, (body: unknown) => Response | Promise<Response>> = {
      ...baseRoutes(),
      'GET /v1/requests?queue=inbox': () => page([pending]),
      [`POST /v1/work-requests/${pending.id}/decide`]: () => Response.json(accepted),
    };
    const { runtime, calls } = scriptedRuntime(routes, { migrated: ['approvals', 'tasks', 'contacts'] });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    const opened: ServerDestination[] = [];
    mountRequests(runtime, { open: (destination) => opened.push(destination) });
    const user = userEvent.setup();

    fireEvent.click(await screen.findByRole('button', { name: /Ship launch checklist/ }));
    expect(await screen.findByRole('region', { name: 'Triage decision' })).toBeTruthy();
    await pick(user, 'Project', 'Q4 Launch');
    await pick(user, 'Priority', 'High');
    await user.click(screen.getByRole('button', { name: 'Accept & create work' }));

    expect(await screen.findByRole('button', { name: /Open work item/ })).toBeTruthy();
    expect(screen.getAllByText('Accepted').length).toBeGreaterThan(0);
    const post = calls.find((call) => call.key === `POST /v1/work-requests/${pending.id}/decide`);
    expect(post?.body).toMatchObject({
      expectedVersion: 1,
      decision: 'accept',
      assigneeId: ADA_ID,
      projectId: PROJECT_Q4,
      priority: 'high',
    });
    expect(post?.body).toMatchObject({ duplicateOfId: null, destinationTeamId: null });

    fireEvent.click(screen.getByRole('button', { name: /Open work item/ }));
    expect(opened).toEqual([{ kind: 'item', id: accepted.resultItemId }]);
  });

  it('shows an explicit permission error when the server refuses a triage action', async () => {
    const pending = requestFixture({ id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4802', title: 'Needs review' });
    const routes: Record<string, (body: unknown) => Response | Promise<Response>> = {
      ...baseRoutes(),
      'GET /v1/requests?queue=inbox': () => page([pending]),
      [`POST /v1/work-requests/${pending.id}/decide`]: () => envelope(403, 'permission_denied'),
    };
    const { runtime } = scriptedRuntime(routes, { migrated: ['approvals', 'tasks', 'contacts'] });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);
    fireEvent.click(await screen.findByRole('button', { name: /Needs review/ }));
    expect(await screen.findByRole('button', { name: 'Accept & create work' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Accept & create work' }));
    expect(await screen.findByText('You don’t have permission to perform this action.')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /Open work item/ }));
    expect(screen.getAllByText('Waiting for triage').length).toBeGreaterThan(0);
  });

  it('relocks unauthorized members out of triage', async () => {
    const member = { ...ME, organization: { ...ME.organization, role: 'member' as const } };
    const pending = requestFixture({
      id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4803',
      title: 'Marketing queue request',
      destinationTeamId: TEAM_MKT,
    });
    const routes: Record<string, (body: unknown) => Response | Promise<Response>> = {
      ...baseRoutes(),
      'GET /v1/requests?queue=inbox': () => page([pending]),
    };
    const { runtime } = scriptedRuntime(routes, { migrated: ['approvals', 'tasks', 'contacts'] });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime, { me: member });
    fireEvent.click(await screen.findByRole('button', { name: /Marketing queue request/ }));
    expect(await screen.findByText('Only an authorized reviewer for this queue can triage this request.')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Accept & create work' }));
  });

  it('retries duplicate triage with the same POST key and renders a redacted result safely', async () => {
    const pending = requestFixture({ id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4804', title: 'Duplicate bug report' });
    const duplicated = {
      ...pending,
      decisionStatus: 'duplicate',
      fulfillmentStatus: 'resolved',
      decisionReason: 'Already tracked',
      reviewerId: ADA_ID,
      resultItemId: null,
      resultItemKey: null,
      hasResultAccess: false,
      version: 2,
    };
    let attempts = 0;
    const { runtime, calls } = scriptedRuntimeWithHeaders({
      ...baseRoutes(),
      'GET /v1/requests?queue=inbox': () => page([pending]),
      [`POST /v1/work-requests/${pending.id}/decide`]: () => {
        attempts += 1;
        if (attempts === 1) return envelope(503, 'unavailable');
        return Response.json(duplicated);
      },
    });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);
    const user = userEvent.setup();
    fireEvent.click(await screen.findByRole('button', { name: /Duplicate bug report/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Duplicate' }));
    fireEvent.change(screen.getByLabelText('Existing work item ID'), {
      target: { value: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4899' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Mark duplicate' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Mark duplicate' }));

    expect(await screen.findByText(/Marked duplicate of existing work you can’t access/)).toBeTruthy();
    expect(screen.getAllByText('Duplicate').length).toBeGreaterThan(0);
    expectAbsent(screen.queryByRole('button', { name: /Open work item/ }));
    const posts = calls.filter((call) => call.key === `POST /v1/work-requests/${pending.id}/decide`);
    expect(posts).toHaveLength(2);
    expect(posts[0].headers['idempotency-key']).toBeTruthy();
    expect(posts[1].headers['idempotency-key']).toBe(posts[0].headers['idempotency-key']);
    expect(posts[1].body).toMatchObject({
      expectedVersion: 1,
      decision: 'duplicate',
      duplicateOfId: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4899',
    });
  });

  it('reroutes a request to another team with a reason', async () => {
    const pending = requestFixture({ id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4805', title: 'Invoice question' });
    const rerouted = {
      ...pending,
      destinationTeamId: TEAM_MKT,
      decisionReason: 'Finance owns the sender.',
      version: 2,
    };
    const routes: Record<string, (body: unknown) => Response | Promise<Response>> = {
      ...baseRoutes(),
      'GET /v1/requests?queue=inbox': () => page([pending]),
      [`POST /v1/work-requests/${pending.id}/decide`]: () => Response.json(rerouted),
    };
    const { runtime, calls } = scriptedRuntime(routes, { migrated: ['approvals', 'tasks', 'contacts'] });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);
    const user = userEvent.setup();
    fireEvent.click(await screen.findByRole('button', { name: /Invoice question/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Move queue' }));
    await pick(user, 'Destination team', 'Marketing');
    fireEvent.change(screen.getByLabelText('Reason for moving'), { target: { value: 'Finance owns the sender.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Move to team' }));
    expect(await screen.findByText('Finance owns the sender.')).toBeTruthy();
    const post = calls.find((call) => call.key === `POST /v1/work-requests/${pending.id}/decide`);
    expect(post?.body).toMatchObject({
      expectedVersion: 1,
      decision: 'reroute',
      projectId: null,
      destinationTeamId: TEAM_MKT,
      reason: 'Finance owns the sender.',
    });
  });

  it('refreshes on a 409 conflict and uses the latest expectedVersion on the next attempt', async () => {
    const pending = requestFixture({ id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4806', requestNumber: 'REQ-406', title: 'Concurrent triage', version: 1 });
    const latest = { ...pending, version: 2, requestNumber: 'REQ-406' };
    let inboxCalls = 0;
    let fail = true;
    const routes: Record<string, (body: unknown) => Response | Promise<Response>> = {
      ...baseRoutes(),
      'GET /v1/requests?queue=inbox': () => {
        inboxCalls += 1;
        return page([inboxCalls === 1 ? pending : latest]);
      },
      [`POST /v1/work-requests/${pending.id}/decide`]: (body) => {
        if (fail) return envelope(409, 'conflict');
        return Response.json({ ...latest, decisionStatus: 'approved', version: 3, ...(body as object) });
      },
    };
    const { runtime, calls } = scriptedRuntime(routes, { migrated: ['approvals', 'tasks', 'contacts'] });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);
    fireEvent.click(await screen.findByRole('button', { name: /Concurrent triage/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Accept & create work' }));
    expect(await screen.findByText('This request changed. Review the latest version before trying again.')).toBeTruthy();
    await waitFor(() => expect(screen.getByText('v2')).toBeTruthy());
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Accept & create work' }));
    await waitFor(() => expect(calls.filter((call) => call.key.includes('/decide')).length).toBe(2));
    const posts = calls.filter((call) => call.key.includes('/decide'));
    expect(posts[0].body).toMatchObject({ expectedVersion: 1 });
    expect(posts[1].body).toMatchObject({ expectedVersion: 2 });
  });
});
