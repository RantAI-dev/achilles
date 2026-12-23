import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { envelope, scriptedRuntime, tick } from '../../../../auth/__tests__/fakeServer';
import { resetAllStores } from '../../../../store/resetRegistry';
import type { ServerDestination } from '../../../tasks/serverWork/contract';
import {
  ADA_ID,
  GRACE_ID,
  TEAM_ENG,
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

function step(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    revision: 1,
    name: 'Finance approval',
    approverId: ADA_ID,
    teamId: null,
    status: 'pending',
    decidedBy: null,
    decidedAt: null,
    reason: null,
    ...overrides,
  };
}

describe('ServerRequests formal approvals and fulfillment', () => {
  it('approves two steps, fulfills once, resolves, and opens the fulfillment task', async () => {
    const request = requestFixture({
      id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4901',
      requestNumber: 'REQ-501',
      serviceId: 'purchase_equipment',
      title: 'Camera stand',
      description: 'For the studio kit.',
      reporterId: GRACE_ID,
      destinationTeamId: null,
      priority: 'high',
      answers: { amount: '$120', item: 'Camera stand' },
      fulfillmentMode: 'work_item',
      fulfillmentStatus: 'not_started',
      steps: [
        step('0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4911', { name: 'Finance approval' }),
        step('0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4912', { name: 'Executive approval' }),
      ],
    });
    const partial = {
      ...request,
      version: 2,
      steps: [
        { ...request.steps[0], status: 'approved', decidedBy: ADA_ID, decidedAt: '2026-12-10T09:00:00.000Z', reason: 'Approved' },
        request.steps[1],
      ],
    };
    const approved = {
      ...request,
      version: 3,
      decisionStatus: 'approved',
      reviewerId: ADA_ID,
      fulfillmentStatus: 'pending',
      fulfillmentStepId: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4920',
      steps: partial.steps.map((s) => ({ ...s, status: 'approved', decidedBy: ADA_ID, decidedAt: '2026-12-10T09:05:00.000Z' })),
    };
    const fulfilled = {
      ...approved,
      version: 4,
      fulfillmentStatus: 'in_progress',
      resultItemId: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4999',
      resultItemKey: 'OPS-7',
      hasResultAccess: true,
    };
    const resolved = { ...fulfilled, version: 5, fulfillmentStatus: 'resolved' };
    let decisionCount = 0;
    const routes: Record<string, (body: unknown) => Response | Promise<Response>> = {
      ...baseRoutes(),
      'GET /v1/requests?queue=inbox': () => page([request]),
      [`POST /v1/requests/${request.id}/decisions`]: () => {
        decisionCount += 1;
        return Response.json(decisionCount === 1 ? partial : approved);
      },
      [`POST /v1/requests/${request.id}/fulfill`]: () => Response.json(fulfilled),
      [`POST /v1/requests/${request.id}/resolve`]: () => Response.json(resolved),
    };
    const { runtime, calls } = scriptedRuntime(routes, { migrated: ['approvals', 'tasks', 'contacts'] });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    const opened: ServerDestination[] = [];
    mountRequests(runtime, { open: (destination) => opened.push(destination) });

    fireEvent.click(await screen.findByRole('button', { name: /Camera stand/ }));
    expect(await screen.findByRole('region', { name: 'Approval decision' })).toBeTruthy();
    expect(screen.getByText('Finance approval')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve request' }));
    await waitFor(() =>
      expect(calls.filter((call) => call.key.endsWith('/decisions'))).toHaveLength(1),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Approve request' }));

    expect(await screen.findByRole('button', { name: 'Fulfill request' })).toBeTruthy();
    expect(screen.getAllByText('Approved').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Fulfill request' }));

    expect(await screen.findByRole('button', { name: /Open fulfillment task/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resolve request' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Resolution note (optional)'), { target: { value: 'Camera stand delivered' } });
    fireEvent.click(screen.getByRole('button', { name: 'Resolve request' }));

    expect(await screen.findByText('Fulfillment confirmed. This request is resolved.')).toBeTruthy();
    expect(screen.getAllByText('Resolved').length).toBeGreaterThan(0);
    expectAbsent(screen.queryByRole('button', { name: 'Resolve request' }));
    fireEvent.click(screen.getByRole('button', { name: /Open fulfillment task/ }));
    expect(opened).toEqual([{ kind: 'item', id: fulfilled.resultItemId }]);

    const decisions = calls.filter((call) => call.key.endsWith('/decisions'));
    expect(decisions).toHaveLength(2);
    expect(decisions[0].body).toMatchObject({
      stepId: request.steps[0].id,
      expectedVersion: 1,
      decision: 'approve',
      reason: null,
    });
    expect(decisions[1].body).toMatchObject({
      stepId: request.steps[1].id,
      expectedVersion: 2,
      decision: 'approve',
    });
    const fulfill = calls.find((call) => call.key.endsWith('/fulfill'));
    expect(fulfill?.body).toMatchObject({
      fulfillmentStepId: approved.fulfillmentStepId,
      assigneeId: ADA_ID,
      projectId: null,
      teamId: null,
      priority: 'high',
    });
    const resolve = calls.find((call) => call.key.endsWith('/resolve'));
    expect(resolve?.body).toMatchObject({
      expectedVersion: 4,
      note: 'Camera stand delivered',
    });
  });

  it('requires a reason to request changes and sends the expected decision payload', async () => {
    const request = requestFixture({
      id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4902',
      requestNumber: 'REQ-502',
      serviceId: 'purchase_equipment',
      title: 'Desk lamp',
      reporterId: GRACE_ID,
      answers: { amount: '$80' },
      steps: [step('0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4913')],
    });
    const changes = {
      ...request,
      version: 2,
      decisionStatus: 'changes_requested',
      decisionReason: 'Attach quote',
      reviewerId: ADA_ID,
      fulfillmentStatus: 'halted',
      steps: [{ ...request.steps[0], status: 'changes_requested', decidedBy: ADA_ID, reason: 'Attach quote' }],
    };
    const routes: Record<string, (body: unknown) => Response | Promise<Response>> = {
      ...baseRoutes(),
      'GET /v1/requests?queue=inbox': () => page([request]),
      [`POST /v1/requests/${request.id}/decisions`]: () => Response.json(changes),
    };
    const { runtime, calls } = scriptedRuntime(routes, { migrated: ['approvals', 'tasks', 'contacts'] });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);
    fireEvent.click(await screen.findByRole('button', { name: /Desk lamp/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Decline request' }));
    expect(await screen.findByText('Add a reason for declining.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Request changes' }));
    expect(await screen.findByText('Add a reason for requesting changes.')).toBeTruthy();
    expect(calls.some((call) => call.key.endsWith('/decisions'))).toBe(false);

    fireEvent.change(screen.getByLabelText('Decision note'), { target: { value: 'Attach quote' } });
    fireEvent.click(screen.getByRole('button', { name: 'Request changes' }));
    expect(await screen.findByText('Waiting for Grace Hopper to revise and resubmit.')).toBeTruthy();
    expect(screen.getAllByText(/Attach quote/).length).toBeGreaterThan(0);
    const post = calls.find((call) => call.key.endsWith('/decisions'));
    expect(post?.body).toMatchObject({
      stepId: request.steps[0].id,
      expectedVersion: 1,
      decision: 'request_changes',
      reason: 'Attach quote',
    });
  });

  it('revises answers and resubmits while preserving earlier revision history', async () => {
    const request = requestFixture({
      id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4903',
      requestNumber: 'REQ-503',
      serviceId: 'purchase_equipment',
      title: 'Noise cancelling headphones',
      description: 'For the editing desk.',
      reporterId: ADA_ID,
      projectId: TEAM_ENG,
      answers: { amount: '$120', item: 'Headphones' },
      fulfillmentMode: 'work_item',
      decisionStatus: 'changes_requested',
      decisionReason: 'Attach quote',
      version: 3,
      revision: 1,
      steps: [step('0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4914', {
        name: 'Finance approval',
        approverId: GRACE_ID,
        status: 'changes_requested',
        decidedBy: GRACE_ID,
        decidedAt: '2026-12-10T09:00:00.000Z',
        reason: 'Attach quote',
      })],
    });
    const resubmitted = {
      ...request,
      version: 4,
      revision: 2,
      decisionStatus: 'pending',
      decisionReason: 'Added quote Q-42',
      answers: { amount: '$150', item: 'Headphones' },
      steps: [
        request.steps[0],
        {
          id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4915',
          revision: 2,
          name: 'Finance approval',
          approverId: GRACE_ID,
          teamId: null,
          status: 'pending',
          decidedBy: null,
          decidedAt: null,
          reason: null,
        },
      ],
    };
    const routes: Record<string, (body: unknown) => Response | Promise<Response>> = {
      ...baseRoutes(),
      'GET /v1/requests?queue=submitted': () => page([request]),
      [`POST /v1/requests/${request.id}/resubmit`]: () => Response.json(resubmitted),
    };
    const { runtime, calls } = scriptedRuntime(routes, { migrated: ['approvals', 'tasks', 'contacts'] });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);
    fireEvent.click(screen.getByRole('tab', { name: 'Submitted' }));
    fireEvent.click(await screen.findByRole('button', { name: /Noise cancelling headphones/ }));
    expect(await screen.findByRole('heading', { name: 'Revise and resubmit' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Amount / scope'), { target: { value: '$150' } });
    fireEvent.change(screen.getByLabelText('Revision note'), { target: { value: 'Added quote Q-42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Resubmit revision' }));

    expect(await screen.findByText('v4')).toBeTruthy();
    expect(screen.getByText('Revision 1')).toBeTruthy();
    expect(screen.getByText('Revision 2')).toBeTruthy();
    expect(screen.getByText('Earlier')).toBeTruthy();
    expect(screen.getByText('Current')).toBeTruthy();
    expect(screen.getByText('Attach quote')).toBeTruthy();
    expect(screen.getByText('$150')).toBeTruthy();
    const post = calls.find((call) => call.key.endsWith('/resubmit'));
    expect(post?.body).toEqual({
      expectedVersion: 3,
      revisionNote: 'Added quote Q-42',
      answers: { amount: '$150', item: 'Headphones' },
    });
  });

  it('blocks self-approval and shows explicit permission errors from the server', async () => {
    const selfRequest = requestFixture({
      id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4904',
      requestNumber: 'REQ-504',
      serviceId: 'purchase_equipment',
      title: 'Self approval blocked',
      reporterId: ADA_ID,
      answers: { amount: '$50' },
      steps: [step('0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4916')],
    });
    const deniedRequest = requestFixture({
      id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4905',
      requestNumber: 'REQ-505',
      serviceId: 'purchase_equipment',
      title: 'Denied decision',
      reporterId: GRACE_ID,
      answers: { amount: '$75' },
      steps: [step('0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4917')],
    });
    const routes: Record<string, (body: unknown) => Response | Promise<Response>> = {
      ...baseRoutes(),
      'GET /v1/requests?queue=inbox': () => page([selfRequest, deniedRequest]),
      [`POST /v1/requests/${deniedRequest.id}/decisions`]: () => envelope(403, 'permission_denied'),
    };
    const { runtime } = scriptedRuntime(routes, { migrated: ['approvals', 'tasks', 'contacts'] });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);

    fireEvent.click(await screen.findByRole('button', { name: /Self approval blocked/ }));
    expect(await screen.findByText('Self-approval is disabled for this request.')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Approve request' }));

    fireEvent.click(screen.getByRole('button', { name: /Denied decision/ }));
    expect(await screen.findByRole('button', { name: 'Approve request' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve request' }));
    expect(await screen.findByText('You don’t have permission to perform this action.')).toBeTruthy();
    expect(screen.getAllByText('Waiting for approval').length).toBeGreaterThan(0);
  });

  it('renders a redacted fulfillment result without exposing a link', async () => {
    const request = requestFixture({
      id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4906',
      requestNumber: 'REQ-506',
      serviceId: 'purchase_equipment',
      title: 'Private fulfillment',
      reporterId: GRACE_ID,
      answers: { amount: '$90' },
      decisionStatus: 'approved',
      decisionReason: 'Approved',
      version: 3,
      steps: [step('0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4918', { status: 'approved', decidedBy: ADA_ID, reason: 'Approved' })],
      fulfillmentMode: 'work_item',
      fulfillmentStatus: 'in_progress',
      resultItemId: null,
      resultItemKey: null,
      hasResultAccess: false,
    });
    const routes: Record<string, (body: unknown) => Response | Promise<Response>> = {
      ...baseRoutes(),
      'GET /v1/requests?queue=inbox': () => page([request]),
    };
    const { runtime } = scriptedRuntime(routes, { migrated: ['approvals', 'tasks', 'contacts'] });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);
    fireEvent.click(await screen.findByRole('button', { name: /Private fulfillment/ }));
    expect(await screen.findByText('The fulfillment task is in a workspace you don’t have access to.')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /Open fulfillment task/ }));
    expect(screen.getByRole('button', { name: 'Resolve request' })).toBeTruthy();
  });

  it('retains the decision POST key when a server unavailable error is retried', async () => {
    const request = requestFixture({
      id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4907',
      requestNumber: 'REQ-507',
      serviceId: 'purchase_equipment',
      title: 'Retry decision',
      reporterId: GRACE_ID,
      answers: { amount: '$60' },
      steps: [step('0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4919')],
    });
    let attempts = 0;
    const { runtime, calls } = scriptedRuntimeWithHeaders({
      ...baseRoutes(),
      'GET /v1/requests?queue=inbox': () => page([request]),
      [`POST /v1/requests/${request.id}/decisions`]: () => {
        attempts += 1;
        if (attempts === 1) return envelope(503, 'unavailable');
        return Response.json({ ...request, version: 2, decisionStatus: 'approved', fulfillmentStatus: 'pending', fulfillmentStepId: 'fstep-2', steps: [{ ...request.steps[0], status: 'approved' }] });
      },
    });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);
    fireEvent.click(await screen.findByRole('button', { name: /Retry decision/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve request' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve request' }));
    expect(await screen.findByRole('button', { name: 'Fulfill request' })).toBeTruthy();
    const posts = calls.filter((call) => call.key.endsWith('/decisions'));
    expect(posts).toHaveLength(2);
    expect(posts[0].headers['idempotency-key']).toBeTruthy();
    expect(posts[1].headers['idempotency-key']).toBe(posts[0].headers['idempotency-key']);
    expect(posts[1].body).toEqual(posts[0].body);
  });
});
