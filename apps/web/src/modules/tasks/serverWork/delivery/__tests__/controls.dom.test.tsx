import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { scriptedRuntime, envelope } from '../../../../../auth/__tests__/fakeServer';
import { resetAllStores } from '../../../../../store/resetRegistry';
import {
  CURRENT_USER,
  RECIPIENT,
  directoryPage,
  instrumentRequests,
  makeProject,
  mountDelivery,
  page,
} from './harness';

afterEach(() => resetAllStores());

describe('ServerDelivery overview', () => {
  it('shows live health, reasons, progress, lead, baseline/target and attention links', async () => {
    const controls = {
      projectId: 'p',
      state: 'active',
      version: 3,
      health: 'at_risk',
      healthReasons: ['overdue_task', 'high_risk'],
      baselineTargetOn: '2026-12-10',
      targetOn: '2026-12-15',
      deliverableTotal: 4,
      deliverableDone: 1,
      openHighRiskCount: 1,
      pendingHandoverId: null,
      budget: null,
    };
    const { runtime } = scriptedRuntime({
      'GET /v1/contacts/directory?limit=200': directoryPage(),
      'GET /v1/projects/p/controls': () => Response.json(controls),
      'GET /v1/work-items?projectId=p': () => page([
        { id: 'i1', key: 'PRJ-1', title: 'Late integration', category: 'todo', isBlocked: true, dueOn: '2026-11-30', priority: 'high' },
      ]),
    }, { migrated: ['tasks', 'contacts'] });
    const { destinations } = mountDelivery(makeProject({ leadId: RECIPIENT }), 'overview', runtime);

    expect(await screen.findByText('At risk')).toBeTruthy();
    expect(screen.getByText('1/4')).toBeTruthy();
    expect(screen.getByText('Overdue task: open work is past its due date.')).toBeTruthy();
    expect(screen.getByText('High risk: a high-severity risk is still open.')).toBeTruthy();
    expect(screen.getByText('Sam Lee')).toBeTruthy();
    expect(screen.getByText('Dec 10')).toBeTruthy();
    expect(screen.getByText('Dec 15')).toBeTruthy();
    expect(await screen.findByText('Late integration')).toBeTruthy();

    fireEvent.click(screen.getByText('Overdue task: open work is past its due date.'));
    expect(destinations).toContainEqual({ kind: 'project', id: 'p', tab: 'work' });
    fireEvent.click(screen.getByText('Late integration'));
    expect(destinations).toContainEqual({ kind: 'item', id: 'i1' });
  });

  it('never leaks budget figures or fetches the budget without finance access', async () => {
    const { runtime, calls } = scriptedRuntime({
      'GET /v1/contacts/directory?limit=200': directoryPage(),
      'GET /v1/projects/p/milestones': () => page([]),
      'GET /v1/projects/p/target-changes': () => page([]),
      'GET /v1/projects/p/risks': () => page([]),
      'GET /v1/projects/p/finance-access': () => page([]),
      'GET /v1/projects/p/controls': () => Response.json({
        projectId: 'p', state: 'active', version: 1, health: 'at_risk',
        healthReasons: ['budget_overrun'], baselineTargetOn: null, targetOn: null,
        deliverableTotal: 1, deliverableDone: 1, openHighRiskCount: 0, pendingHandoverId: null,
        budget: { projectId: 'p', budget: { amount: 100000, currency: 'USD' }, spent: { amount: 20000, currency: 'USD' }, committed: { amount: 100000, currency: 'USD' }, remaining: { amount: -20000, currency: 'USD' }, isOverrun: true, version: 1, updatedAt: '2026-12-01T00:00:00.000Z' },
      }),
    }, { migrated: ['tasks', 'contacts'] });
    const { unmount } = mountDelivery(makeProject({ budgetAccess: null }), 'controls', runtime);
    expect(await screen.findByText(/Budget details are restricted to people with explicit Finance access/)).toBeTruthy();
    expectAbsent(screen.queryByText(/Approved budget/));
    expectAbsent(screen.queryByText(/\$/));
    expect(calls.some(call => call.key.includes('/budget'))).toBe(false);
    unmount();
  });

  it('redacts budget health reasons and figures from unauthorized overview viewers', async () => {
    const { runtime } = scriptedRuntime({
      'GET /v1/contacts/directory?limit=200': directoryPage(),
      'GET /v1/projects/p/controls': () => Response.json({
        projectId: 'p', state: 'active', version: 1, health: 'at_risk',
        healthReasons: ['budget_overrun'], baselineTargetOn: null, targetOn: null,
        deliverableTotal: 1, deliverableDone: 1, openHighRiskCount: 0, pendingHandoverId: null,
        budget: null,
      }),
    }, { migrated: ['tasks', 'contacts'] });
    mountDelivery(makeProject({ budgetAccess: null }), 'overview', runtime);
    expect(await screen.findByText('At risk')).toBeTruthy();
    expectAbsent(screen.queryByText(/Budget overrun/));
    expectAbsent(screen.queryByText(/remaining/));
    expectAbsent(screen.queryByText(/\$/));
  });
});

describe('ServerDelivery controls', () => {
  it('creates/edits milestones, retries a conflicted target change with refreshed data, and resolves a risk', async () => {
    let milestones: Record<string, unknown>[] = [];
    let changes: Record<string, unknown>[] = [];
    let risks: Record<string, unknown>[] = [];
    let targetAttempts = 0;
    const { runtime, calls } = scriptedRuntime({
      'GET /v1/contacts/directory?limit=200': directoryPage(),
      'GET /v1/projects/p/finance-access': () => page([]),
      'GET /v1/projects/p/milestones': () => page(milestones),
      'POST /v1/projects/p/milestones': body => {
        const input = body as Record<string, unknown>;
        const row = {
          id: 'm1', projectId: 'p', title: input.title, ownerId: input.ownerId,
          targetOn: input.targetOn, baselineTargetOn: input.targetOn,
          isRequired: input.isRequired !== false, status: 'planned', completedAt: null,
          notes: input.notes ?? '', version: 1,
          createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
        };
        milestones = [row];
        return Response.json(row, { status: 201 });
      },
      'PATCH /v1/projects/p/milestones/m1': body => {
        const input = body as Record<string, unknown>;
        if (input.expectedVersion !== milestones[0].version) return envelope(409, 'conflict');
        milestones = [{ ...milestones[0], ...input, version: Number(milestones[0].version) + 1 }];
        return Response.json(milestones[0]);
      },
      'GET /v1/projects/p/target-changes': () => page(changes),
      'POST /v1/projects/p/target-changes': body => {
        const input = body as Record<string, unknown>;
        targetAttempts++;
        if (targetAttempts === 1) {
          return envelope(409, 'conflict', { message: 'The project changed. Reload and try again.' });
        }
        const row = {
          id: 'tc1', projectId: 'p', actorId: CURRENT_USER,
          baselineTargetOn: '2026-12-10', previousTargetOn: '2026-12-15',
          newTargetOn: input.newTargetOn, reason: input.reason,
          impactedTaskCount: 1, impactedMilestoneCount: 1, projectVersion: 2,
          createdAt: '2026-12-02T00:00:00.000Z',
        };
        changes = [row];
        return Response.json(row, { status: 201 });
      },
      'GET /v1/projects/p/risks': () => page(risks),
      'POST /v1/projects/p/risks': body => {
        const input = body as Record<string, unknown>;
        const row = {
          id: 'r1', projectId: 'p', title: input.title, ownerId: input.ownerId,
          severity: input.severity, mitigation: input.mitigation ?? '', targetOn: input.targetOn ?? null,
          status: 'open', resolutionNote: '', resolvedBy: null, resolvedAt: null, version: 1,
          createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
        };
        risks = [row];
        return Response.json(row, { status: 201 });
      },
      'PATCH /v1/projects/p/risks/r1': body => {
        const input = body as Record<string, unknown>;
        if (input.expectedVersion !== risks[0].version) return envelope(409, 'conflict');
        risks = [{ ...risks[0], ...input, resolvedBy: input.status === 'resolved' ? CURRENT_USER : null, resolvedAt: '2026-12-03T00:00:00.000Z', version: Number(risks[0].version) + 1 }];
        return Response.json(risks[0]);
      },
    }, { migrated: ['tasks', 'contacts'] });
    mountDelivery(makeProject(), 'controls', runtime);

    fireEvent.click(await screen.findByRole('button', { name: /New milestone/ }));
    const milestoneForm = screen.getByRole('form', { name: 'New milestone' });
    fireEvent.change(within(milestoneForm).getByLabelText('Title'), { target: { value: 'Legal review' } });
    fireEvent.change(within(milestoneForm).getByLabelText('Target date'), { target: { value: '2026-12-12' } });
    fireEvent.click(within(milestoneForm).getByRole('button', { name: 'Save milestone' }));
    await waitFor(() => expect(screen.getByText('Legal review')).toBeTruthy());
    const createCall = calls.find(call => call.key === 'POST /v1/projects/p/milestones');
    expect(createCall?.body).toEqual({
      title: 'Legal review', ownerId: CURRENT_USER, targetOn: '2026-12-12',
      isRequired: true, notes: '',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Edit milestone Legal review' }));
    const editForm = screen.getByRole('form', { name: 'Edit milestone' });
    fireEvent.change(within(editForm).getByLabelText('Title'), { target: { value: 'Legal signoff' } });
    fireEvent.change(within(editForm).getByLabelText('Status'), { target: { value: 'completed' } });
    fireEvent.click(within(editForm).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.getByText('Legal signoff')).toBeTruthy());
    expect(calls.find(call => call.key === 'PATCH /v1/projects/p/milestones/m1')?.body).toMatchObject({
      expectedVersion: 1, title: 'Legal signoff', status: 'completed', ownerId: CURRENT_USER, targetOn: '2026-12-12',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Change target' }));
    const targetForm = screen.getByRole('form', { name: 'Change target' });
    fireEvent.change(within(targetForm).getByLabelText('New target'), { target: { value: '2026-12-20' } });
    fireEvent.change(within(targetForm).getByLabelText('Reason'), { target: { value: 'Customer request' } });
    fireEvent.click(within(targetForm).getByRole('button', { name: 'Save target change' }));
    expect(await within(targetForm).findByText('The project changed. Reload and try again.')).toBeTruthy();
    expect((within(targetForm).getByLabelText('Reason') as HTMLTextAreaElement).value).toBe('Customer request');
    fireEvent.click(within(targetForm).getByRole('button', { name: 'Save target change' }));
    await waitFor(() => expect(screen.getByText(/Dec 15 → Dec 20/)).toBeTruthy());
    const targetCalls = calls.filter(call => call.key === 'POST /v1/projects/p/target-changes');
    expect(targetCalls).toHaveLength(2);
    expect(targetCalls[0].body).toEqual({ expectedVersion: 1, newTargetOn: '2026-12-20', reason: 'Customer request' });
    expect(calls.some(call => call.key.includes('/v1/work-items'))).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Log risk' }));
    const riskForm = screen.getByRole('form', { name: 'New risk' });
    fireEvent.change(within(riskForm).getByLabelText('Risk'), { target: { value: 'Vendor delay' } });
    fireEvent.change(within(riskForm).getByLabelText('Severity'), { target: { value: 'high' } });
    fireEvent.change(within(riskForm).getByLabelText('Mitigation'), { target: { value: 'Escalated with vendor' } });
    fireEvent.click(within(riskForm).getByRole('button', { name: 'Save risk' }));
    expect(await screen.findByText('Vendor delay')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Resolve risk' }));
    const decisionForm = screen.getByRole('form', { name: 'Resolve risk' });
    fireEvent.change(within(decisionForm).getByLabelText('Resolution note'), { target: { value: 'Vendor confirmed' } });
    fireEvent.click(within(decisionForm).getByRole('button', { name: 'Resolve risk' }));
    await waitFor(() => expect(screen.getByText(/Resolution: Vendor confirmed/)).toBeTruthy());
    expect(calls.find(call => call.key === 'PATCH /v1/projects/p/risks/r1')?.body).toMatchObject({
      expectedVersion: 1, status: 'resolved', resolutionNote: 'Vendor confirmed',
    });
  });

  it('keeps single-currency integer minor-unit budget and payment mutations guarded', async () => {
    let budget: Record<string, unknown> | null = null;
    const { runtime, calls } = scriptedRuntime({
      'GET /v1/contacts/directory?limit=200': directoryPage(),
      'GET /v1/projects/p/milestones': () => page([]),
      'GET /v1/projects/p/target-changes': () => page([]),
      'GET /v1/projects/p/risks': () => page([]),
      'GET /v1/projects/p/finance-access': () => page([]),
      'GET /v1/projects/p/budget': () => budget ? Response.json(budget) : envelope(404, 'not_found'),
      'PUT /v1/projects/p/budget': body => {
        const input = body as {
          expectedVersion?: number;
          budget: { amount: number; currency: string };
          spent: { amount: number; currency: string };
          committed: { amount: number; currency: string };
        };
        const remaining = input.budget.amount - input.spent.amount - input.committed.amount;
        budget = {
          projectId: 'p',
          budget: input.budget, spent: input.spent, committed: input.committed,
          remaining: { amount: remaining, currency: input.budget.currency },
          isOverrun: remaining < 0, version: 1, updatedAt: '2026-12-01T00:00:00.000Z',
        };
        return Response.json(budget);
      },
      'POST /v1/projects/p/budget/payments': body => {
        const input = body as {
          expectedVersion: number;
          payment: { amount: number; currency: string };
        };
        if (!budget || input.expectedVersion !== budget.version) return envelope(409, 'conflict');
        const current = budget as {
          budget: { amount: number; currency: string };
          spent: { amount: number; currency: string };
          committed: { amount: number; currency: string };
          version: number;
        };
        const spent = current.spent.amount + input.payment.amount;
        const committed = current.committed.amount - Math.min(input.payment.amount, current.committed.amount);
        const remaining = current.budget.amount - spent - committed;
        budget = {
          ...current, spent: { amount: spent, currency: current.spent.currency },
          committed: { amount: committed, currency: current.committed.currency },
          remaining: { amount: remaining, currency: current.budget.currency },
          isOverrun: remaining < 0, version: current.version + 1,
        };
        return Response.json(budget);
      },
    }, { migrated: ['tasks', 'contacts'] });
    mountDelivery(makeProject(), 'controls', runtime);

    fireEvent.click(await screen.findByRole('button', { name: 'Set budget' }));
    const form = screen.getByRole('form', { name: 'Set budget' });
    fireEvent.change(within(form).getByLabelText('Approved budget'), { target: { value: '100' } });
    fireEvent.change(within(form).getByLabelText('Spent'), { target: { value: '20' } });
    fireEvent.change(within(form).getByLabelText('Committed'), { target: { value: '40' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save budget' }));
    await waitFor(() => expect(screen.getAllByText('$40.00').length).toBeGreaterThan(0));
    expect(calls.find(call => call.key === 'PUT /v1/projects/p/budget')?.body).toEqual({
      expectedVersion: 0,
      budget: { amount: 10000, currency: 'USD' },
      spent: { amount: 2000, currency: 'USD' },
      committed: { amount: 4000, currency: 'USD' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Record payment' }));
    const payForm = screen.getByRole('form', { name: 'Record payment' });
    fireEvent.change(within(payForm).getByLabelText('Payment amount'), { target: { value: '10' } });
    fireEvent.click(within(payForm).getByRole('button', { name: 'Confirm payment' }));
    await waitFor(() => expect(calls.some(call => call.key === 'POST /v1/projects/p/budget/payments')).toBe(true));
    expect(calls.find(call => call.key === 'POST /v1/projects/p/budget/payments')?.body).toEqual({
      expectedVersion: 1,
      payment: { amount: 1000, currency: 'USD' },
    });
    await waitFor(() => expect(screen.getAllByText('$30.00').length).toBeGreaterThanOrEqual(2));
    expect(screen.getAllByText('$40.00').length).toBeGreaterThan(0);
  });

  it('reuses one idempotency key for the same operation retry, uses a new key when the body changes, and guards double submission', async () => {
    let risks: Record<string, unknown>[] = [];
    let attempts = 0;
    let releasePending: (() => void) | null = null;
    const { runtime } = scriptedRuntime({
      'GET /v1/contacts/directory?limit=200': directoryPage(),
      'GET /v1/projects/p/finance-access': () => page([]),
      'GET /v1/projects/p/milestones': () => page([]),
      'GET /v1/projects/p/target-changes': () => page([]),
      'GET /v1/projects/p/risks': () => page(risks),
      'POST /v1/projects/p/risks': body => {
        attempts++;
        if (attempts === 1) return envelope(503, 'unavailable', { message: 'Temporarily unavailable.' });
        const input = body as Record<string, unknown>;
        const row = {
          id: `r${attempts}`, projectId: 'p', title: input.title, ownerId: input.ownerId,
          severity: input.severity, mitigation: input.mitigation ?? '', targetOn: null,
          status: 'open', resolutionNote: '', resolvedBy: null, resolvedAt: null, version: 1,
          createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
        };
        if (attempts === 3) {
          return new Promise<Response>(resolve => {
            releasePending = () => {
              risks = [...risks, row];
              resolve(Response.json(row, { status: 201 }));
            };
          });
        }
        risks = [...risks, row];
        return Response.json(row, { status: 201 });
      },
    }, { migrated: ['tasks', 'contacts'] });
    const requests = instrumentRequests(runtime);
    mountDelivery(makeProject(), 'controls', runtime);

    fireEvent.click(await screen.findByRole('button', { name: 'Log risk' }));
    let form = screen.getByRole('form', { name: 'New risk' });
    fireEvent.change(within(form).getByLabelText('Risk'), { target: { value: 'Vendor delay' } });
    fireEvent.change(within(form).getByLabelText('Severity'), { target: { value: 'high' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save risk' }));
    expect(await within(form).findByText('Temporarily unavailable.')).toBeTruthy();
    fireEvent.click(within(form).getByRole('button', { name: 'Save risk' }));
    expect(await screen.findByText('Vendor delay')).toBeTruthy();
    const riskPosts = () => requests.filter(req => req.method === 'POST' && req.path === '/v1/projects/p/risks');
    expect(riskPosts()).toHaveLength(2);
    const firstKey = riskPosts()[0].headers?.['Idempotency-Key'];
    expect(firstKey).toBeTruthy();
    expect(riskPosts()[1].headers?.['Idempotency-Key']).toBe(firstKey);

    fireEvent.click(screen.getByRole('button', { name: 'Log risk' }));
    form = screen.getByRole('form', { name: 'New risk' });
    fireEvent.change(within(form).getByLabelText('Risk'), { target: { value: 'Scope creep' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save risk' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Save risk' }));
    await waitFor(() => expect(riskPosts()).toHaveLength(3));
    expect(riskPosts()[2].headers?.['Idempotency-Key']).not.toBe(firstKey);
    expect(riskPosts()[2].headers?.['Idempotency-Key']).toBeTruthy();
    await waitFor(() => expect(releasePending).toBeTruthy());
    releasePending?.();
    expect(await screen.findByText('Scope creep')).toBeTruthy();
  });

  it('manages explicit Finance access from Controls with the live People picker and cache invalidation', async () => {
    let grants: Array<{ projectId: string; userId: string; access: 'read' | 'manage' }> = [];
    const { runtime, calls } = scriptedRuntime({
      'GET /v1/contacts/directory?limit=200': directoryPage(),
      'GET /v1/projects/p/milestones': () => page([]),
      'GET /v1/projects/p/target-changes': () => page([]),
      'GET /v1/projects/p/risks': () => page([]),
      'GET /v1/projects/p/finance-access': () => page(grants),
      [`PUT /v1/projects/p/finance-access/${RECIPIENT}`]: body => {
        const input = body as { access: 'read' | 'manage' };
        grants = [{ projectId: 'p', userId: RECIPIENT, access: input.access }];
        return Response.json(grants[0]);
      },
      [`DELETE /v1/projects/p/finance-access/${RECIPIENT}`]: () => {
        grants = [];
        return new Response(null, { status: 204 });
      },
    }, { migrated: ['tasks', 'contacts'] });
    mountDelivery(makeProject({ budgetAccess: null }), 'controls', runtime);

    expect(await screen.findByRole('heading', { name: 'Finance access' })).toBeTruthy();
    expectAbsent(screen.queryByRole('option', { name: /Alex Morgan/ }));
    fireEvent.click(await screen.findByRole('option', { name: /Sam Lee/ }));
    const form = screen.getByRole('form', { name: 'Grant finance access' });
    fireEvent.change(within(form).getByLabelText('Access'), { target: { value: 'manage' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Grant access' }));

    await waitFor(() => expect(
      calls.find(call => call.key === `PUT /v1/projects/p/finance-access/${RECIPIENT}`)?.body,
    ).toEqual({ access: 'manage' }));
    expect(await screen.findByRole('button', { name: 'Revoke finance access for Sam Lee' })).toBeTruthy();
    expect(calls.filter(call => call.key === 'GET /v1/projects/p/finance-access').length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole('button', { name: 'Revoke finance access for Sam Lee' }));
    await waitFor(() => expect(
      calls.some(call => call.key === `DELETE /v1/projects/p/finance-access/${RECIPIENT}`),
    ).toBe(true));
    expect(await screen.findByText('Finance access revoked.')).toBeTruthy();
    expect(await screen.findByText('No one has explicit Finance access yet.')).toBeTruthy();
  });

  it('does not fall back to project members when live People is unavailable', async () => {
    const { runtime, calls } = scriptedRuntime({
      'GET /v1/projects/p/milestones': () => page([]),
      'GET /v1/projects/p/target-changes': () => page([]),
      'GET /v1/projects/p/risks': () => page([]),
      'GET /v1/projects/p/finance-access': () => page([]),
    }, { migrated: ['tasks', 'contacts'] });
    mountDelivery(makeProject({ budgetAccess: null }), 'controls', runtime, ['tasks']);

    expect(await screen.findByRole('heading', { name: 'Finance access' })).toBeTruthy();
    expect(await screen.findByText(/live People directory is unavailable/)).toBeTruthy();
    expectAbsent(screen.queryByRole('option'));
    expectAbsent(screen.queryByText('Sam Lee'));
    expect(calls.some(call => call.key.includes('/v1/contacts'))).toBe(false);
  });
});
