import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { tick } from '../../../../auth/__tests__/fakeServer';
import { resetAllStores } from '../../../../store/resetRegistry';
import {
  ADA_ID,
  GRACE_ID,
  PRODUCT_ACH,
  PROJECT_Q4,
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

async function pick(user: ReturnType<typeof userEvent.setup>, label: string, option: string) {
  await user.click(screen.getByRole('combobox', { name: label }));
  await user.click(await screen.findByRole('option', { name: option }));
}

function changeValue(element: HTMLElement, value: string) {
  fireEvent.change(element, { target: { value } });
}

async function openService(user: ReturnType<typeof userEvent.setup>, serviceName: string) {
  await user.click(screen.getByRole('tab', { name: 'Catalog' }));
  await user.click(await screen.findByRole('button', { name: new RegExp(serviceName) }));
  return screen.findByRole('dialog');
}

describe('ServerRequests catalog', () => {
  it('creates a scoped work request and reuses the POST key after an unavailable retry', async () => {
    let attempts = 0;
    let submitted: ReturnType<typeof requestFixture>[] = [];
    const created = requestFixture({
      id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4701',
      requestNumber: 'REQ-301',
      title: 'Review assets',
      description: 'Check the launch assets.',
      reporterId: ADA_ID,
      projectId: PROJECT_Q4,
      destinationTeamId: TEAM_ENG,
      priority: 'high',
    });
    const { runtime, calls } = scriptedRuntimeWithHeaders({
      ...baseRoutes(),
      'GET /v1/requests?queue=submitted': () => page(submitted),
      'POST /v1/requests': () => {
        attempts += 1;
        if (attempts === 1) {
          return new Response(JSON.stringify({ error: { code: 'unavailable', message: 'Busy', requestId: 'r1' } }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        submitted = [created];
        return new Response(JSON.stringify(created), { status: 201, headers: { 'Content-Type': 'application/json' } });
      },
    });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);
    const user = userEvent.setup();
    const dialog = await openService(user, 'Request work');
    changeValue(within(dialog).getByLabelText('Title'), 'Review assets');
    changeValue(within(dialog).getByLabelText('Details'), 'Check the launch assets.');
    await pick(user, 'Project', 'Q4 Launch');
    await pick(user, 'Destination team', 'Engineering');
    await pick(user, 'Priority', 'High');
    await user.click(within(dialog).getByRole('button', { name: 'Submit request' }));

    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(within(dialog).getByRole('alert').textContent).toContain('temporarily unavailable');
    await user.click(within(dialog).getByRole('button', { name: 'Submit request' }));

    expect(await screen.findByRole('heading', { name: 'Review assets' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Submitted' }).getAttribute('aria-selected')).toBe('true');
    const posts = calls.filter((call) => call.key === 'POST /v1/requests');
    expect(posts).toHaveLength(2);
    expect(posts[0].headers['idempotency-key']).toBeTruthy();
    expect(posts[1].headers['idempotency-key']).toBe(posts[0].headers['idempotency-key']);
    expect(posts[1].body).toEqual(posts[0].body);
    expect(posts[1].body).toMatchObject({
      serviceId: 'work_request',
      title: 'Review assets',
      description: 'Check the launch assets.',
      projectId: PROJECT_Q4,
      destinationTeamId: TEAM_ENG,
      priority: 'high',
      approvers: null,
    });
  });

  it('routes purchase equipment to a selected approver and excludes self-approval', async () => {
    let submitted: ReturnType<typeof requestFixture>[] = [];
    const created = requestFixture({
      id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4702',
      requestNumber: 'REQ-302',
      serviceId: 'purchase_equipment',
      title: 'Monitor for QA',
      description: '27-inch monitor.',
      reporterId: ADA_ID,
      answers: { amount: '$450' },
      priority: 'high',
      steps: [{
        id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4703',
        revision: 1,
        name: 'Finance approval',
        approverId: GRACE_ID,
        teamId: null,
        status: 'pending',
        decidedBy: null,
        decidedAt: null,
        reason: null,
      }],
    });
    const { runtime, calls } = scriptedRuntimeWithHeaders({
      ...baseRoutes(),
      'GET /v1/requests?queue=submitted': () => page(submitted),
      'POST /v1/requests': (body) => {
        expect(body).toBeTruthy();
        submitted = [created];
        return new Response(JSON.stringify(created), { status: 201, headers: { 'Content-Type': 'application/json' } });
      },
    });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);
    const user = userEvent.setup();
    const dialog = await openService(user, 'Purchase equipment');
    changeValue(within(dialog).getByLabelText('Title'), 'Monitor for QA');
    changeValue(within(dialog).getByLabelText('Details'), '27-inch monitor.');
    changeValue(within(dialog).getByLabelText('Amount / scope (optional)'), '$450');
    await pick(user, 'Approver', 'Grace Hopper');
    await pick(user, 'Priority', 'High');
    expect(within(dialog).getAllByText('Grace Hopper').length).toBeGreaterThan(0);

    await user.click(within(dialog).getByRole('combobox', { name: 'Approver' }));
    const options = await screen.findAllByRole('option');
    expect(options.some((option) => option.textContent?.includes('Ada Lovelace'))).toBe(false);
    await user.click(await screen.findByRole('option', { name: 'Grace Hopper' }));
    await user.click(within(dialog).getByRole('button', { name: 'Submit request' }));

    expect(await screen.findByRole('heading', { name: 'Monitor for QA' })).toBeTruthy();
    const post = calls.find((call) => call.key === 'POST /v1/requests');
    expect(post?.body).toMatchObject({
      serviceId: 'purchase_equipment',
      title: 'Monitor for QA',
      description: '27-inch monitor.',
      answers: { amount: '$450' },
      projectId: null,
      destinationTeamId: null,
      priority: 'high',
      approvers: [{ name: 'Finance approval', approverId: GRACE_ID, teamId: null }],
    });
  });

  it('requires a product for feedback and sends product feedback service data', async () => {
    let submitted: ReturnType<typeof requestFixture>[] = [];
    const created = requestFixture({
      id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4704',
      requestNumber: 'REQ-303',
      serviceId: 'product_feedback',
      title: 'Bulk export missing',
      description: 'Customers need CSV export.',
      reporterId: ADA_ID,
      answers: { productId: PRODUCT_ACH, productName: 'Achilles' },
      fulfillmentMode: 'none',
      fulfillmentStatus: 'not_started',
    });
    const { runtime, calls } = scriptedRuntimeWithHeaders({
      ...baseRoutes(),
      'GET /v1/requests?queue=submitted': () => page(submitted),
      'POST /v1/requests': () => {
        submitted = [created];
        return new Response(JSON.stringify(created), { status: 201, headers: { 'Content-Type': 'application/json' } });
      },
    });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);
    const user = userEvent.setup();
    const dialog = await openService(user, 'Product feedback');
    changeValue(within(dialog).getByLabelText('Title'), 'Bulk export missing');
    changeValue(within(dialog).getByLabelText('Details'), 'Customers need CSV export.');
    await user.click(within(dialog).getByRole('button', { name: 'Submit request' }));

    expect(await screen.findByRole('heading', { name: 'Bulk export missing' })).toBeTruthy();
    expect(screen.getByText(/No work item or delivery promise is created/)).toBeTruthy();
    const post = calls.find((call) => call.key === 'POST /v1/requests');
    expect(post?.body).toMatchObject({
      serviceId: 'product_feedback',
      answers: { productId: PRODUCT_ACH, productName: 'Achilles' },
      projectId: null,
      destinationTeamId: null,
      approvers: null,
    });
  });

  it('sends valid time off and system access service ids with their answers and approvers', async () => {
    let submitted: ReturnType<typeof requestFixture>[] = [];
    const { runtime, calls } = scriptedRuntimeWithHeaders({
      ...baseRoutes(),
      'GET /v1/requests?queue=submitted': () => page(submitted),
      'POST /v1/requests': (raw) => {
        const body = raw as { serviceId: string; title: string; description: string; answers: Record<string, unknown>; destinationTeamId: string | null; projectId: string | null; priority: string; approvers: unknown };
        const created = requestFixture({
          id: `0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c47-${body.serviceId}`,
          requestNumber: 'REQ-304',
          serviceId: body.serviceId,
          title: body.title,
          description: body.description,
          reporterId: ADA_ID,
          answers: body.answers,
          projectId: body.projectId,
          destinationTeamId: body.destinationTeamId,
          priority: body.priority,
          fulfillmentMode: 'none',
          decisionStatus: body.serviceId === 'time_off' ? 'approved' : 'pending',
          fulfillmentStatus: body.serviceId === 'time_off' ? 'resolved' : 'not_started',
          steps: [{
            id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4705',
            revision: 1,
            name: 'Manager approval',
            approverId: GRACE_ID,
            teamId: null,
            status: body.serviceId === 'time_off' ? 'approved' : 'pending',
            decidedBy: body.serviceId === 'time_off' ? GRACE_ID : null,
            decidedAt: body.serviceId === 'time_off' ? '2026-12-10T09:00:00.000Z' : null,
            reason: null,
          }],
        });
        submitted = [created];
        return new Response(JSON.stringify(created), { status: 201, headers: { 'Content-Type': 'application/json' } });
      },
    });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);
    const user = userEvent.setup();

    let dialog = await openService(user, 'Time off');
    changeValue(within(dialog).getByLabelText('Title'), 'Annual leave');
    changeValue(within(dialog).getByLabelText('Details'), 'Family trip.');
    changeValue(within(dialog).getByLabelText('Dates / duration (optional)'), 'Dec 14–16');
    await user.click(within(dialog).getByRole('button', { name: 'Submit request' }));
    expect(await screen.findByRole('heading', { name: 'Annual leave' })).toBeTruthy();
    expect(screen.getByText(/No work item or delivery task was created/)).toBeTruthy();

    await user.click(screen.getByRole('tab', { name: 'Catalog' }));
    await user.click(await screen.findByRole('button', { name: /System access/ }));
    dialog = await screen.findByRole('dialog');
    changeValue(within(dialog).getByLabelText('Title'), 'GitHub access');
    changeValue(within(dialog).getByLabelText('Details'), 'Need repo access.');
    changeValue(within(dialog).getByLabelText('System / access (optional)'), 'GitHub');
    await pick(user, 'Approver', 'Grace Hopper');
    await user.click(within(dialog).getByRole('button', { name: 'Submit request' }));
    expect(await screen.findByRole('heading', { name: 'GitHub access' })).toBeTruthy();

    const posts = calls.filter((call) => call.key === 'POST /v1/requests');
    expect(posts).toHaveLength(2);
    expect(posts[0].body).toMatchObject({
      serviceId: 'time_off',
      answers: { dates: 'Dec 14–16' },
      approvers: null,
    });
    expect(posts[1].body).toMatchObject({
      serviceId: 'system_access',
      answers: { system: 'GitHub' },
      approvers: [{ name: 'Manager approval', approverId: GRACE_ID, teamId: null }],
    });
  });

  it('shows the server validation error and keeps the dialog open on invalid submit', async () => {
    let calls = 0;
    const { runtime } = scriptedRuntimeWithHeaders({
      ...baseRoutes(),
      'POST /v1/requests': () => {
        calls += 1;
        return new Response(JSON.stringify({
          error: {
            code: 'invalid_request',
            message: 'The request is not valid.',
            requestId: 'r1',
            errors: [{ field: '/title', code: 'too_long', message: 'Use 1 to 160 characters.' }],
          },
        }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      },
    });
    runtime.setCapabilities(['approvals', 'tasks', 'contacts']);
    mountRequests(runtime);
    const user = userEvent.setup();
    const dialog = await openService(user, 'Request work');
    changeValue(within(dialog).getByLabelText('Title'), 'Server rejected');
    await user.click(within(dialog).getByRole('button', { name: 'Submit request' }));
    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(calls).toBe(1);
    expect(screen.getByRole('dialog')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Request work' })).toBeTruthy());
  });
});
