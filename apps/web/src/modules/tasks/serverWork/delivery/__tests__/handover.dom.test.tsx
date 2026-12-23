import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { scriptedRuntime } from '../../../../../auth/__tests__/fakeServer';
import { resetAllStores } from '../../../../../store/resetRegistry';
import {
  CURRENT_USER,
  RECIPIENT,
  directoryPage,
  makeProject,
  mountDelivery,
  page,
} from './harness';

afterEach(() => resetAllStores());

function readyRoutes(handovers: Record<string, unknown>[] = []) {
  return {
    'GET /v1/contacts/directory?limit=200': directoryPage(),
    'GET /v1/projects/p/controls': () => Response.json({
      projectId: 'p', state: 'active', version: 2, health: 'complete', healthReasons: [],
      baselineTargetOn: '2026-12-10', targetOn: '2026-12-15',
      deliverableTotal: 2, deliverableDone: 2, openHighRiskCount: 0,
      pendingHandoverId: handovers.find(row => row.status === 'pending')?.id ?? null,
      budget: null,
    }),
    'GET /v1/projects/p/milestones': () => page([
      { id: 'ms1', projectId: 'p', title: 'Ship', ownerId: CURRENT_USER, targetOn: '2026-12-10', baselineTargetOn: '2026-12-10', isRequired: true, status: 'completed', completedAt: '2026-12-09T00:00:00.000Z', notes: '', version: 1, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-09T00:00:00.000Z' },
    ]),
    'GET /v1/projects/p/risks': () => page([]),
    'GET /v1/projects/p/handovers': () => page(handovers),
  };
}

function pendingHandover(overrides: Record<string, unknown> = {}) {
  return {
    id: 'h1', projectId: 'p', submittedBy: 'other', recipientId: RECIPIENT,
    summary: 'Launch delivered', proof: 'https://evidence.test/launch',
    riskAcceptanceNote: null, reviewOn: null, status: 'pending',
    decidedBy: null, decidedAt: null, decisionNote: null, version: 1,
    createdAt: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:00:00.000Z',
    ...overrides,
  };
}

describe('ServerDelivery handover', () => {
  it('shows readiness, selects recipients from the active directory and restricts decisions to the recipient', async () => {
    const handovers: Record<string, unknown>[] = [];
    const { runtime, calls } = scriptedRuntime({
      ...readyRoutes(handovers),
      'POST /v1/projects/p/handovers': body => {
        const input = body as Record<string, unknown>;
        const row = pendingHandover({ ...input, id: 'h1', submittedBy: CURRENT_USER, version: 1, status: 'pending' });
        handovers.push(row);
        return Response.json(row, { status: 201 });
      },
    }, { migrated: ['tasks', 'contacts'] });
    mountDelivery(makeProject({ version: 2 }), 'handover', runtime);

    expect(await screen.findByText('✓ All deliverables are complete.')).toBeTruthy();
    expect(screen.getByText('✓ Required milestones are complete.')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Archive project' }));
    const form = screen.getByRole('form', { name: 'Submit handover' });
    await waitFor(() => expect((within(form).getByLabelText('Recipient') as HTMLSelectElement).value).toBe(RECIPIENT));
    fireEvent.change(within(form).getByLabelText('Package summary'), { target: { value: 'Launch delivered' } });
    fireEvent.change(within(form).getByLabelText('Proof'), { target: { value: 'https://evidence.test/launch' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Submit handover' }));

    expect(await screen.findByText('Pending review')).toBeTruthy();
    expect(calls.find(call => call.key === 'POST /v1/projects/p/handovers')?.body).toEqual({
      recipientId: RECIPIENT,
      summary: 'Launch delivered',
      proof: 'https://evidence.test/launch',
      riskAcceptanceNote: null,
      reviewOn: null,
    });
    expectAbsent(screen.queryByRole('button', { name: 'Accept handover' }));
    expectAbsent(screen.queryByRole('button', { name: 'Return handover' }));
    expect(screen.getByText(/Waiting for Sam Lee to accept or return the handover/)).toBeTruthy();
  });

  it('lets the designated recipient accept, then reopens with a required reason', async () => {
    const handovers: Record<string, unknown>[] = [pendingHandover({ recipientId: CURRENT_USER })];
    const { runtime, calls } = scriptedRuntime({
      ...readyRoutes(handovers),
      'POST /v1/handovers/h1/decide': body => {
        const input = body as Record<string, unknown>;
        handovers[0] = {
          ...handovers[0], status: input.decision === 'accept' ? 'accepted' : 'returned',
          decisionNote: input.reason ?? null, decidedBy: CURRENT_USER,
          decidedAt: '2026-12-13T00:00:00.000Z', version: 2,
        };
        return Response.json(handovers[0]);
      },
      'POST /v1/projects/p/reopen': body => {
        if ((body as Record<string, unknown>).expectedVersion !== 3) return Response.json({ error: { code: 'conflict', message: 'Stale version', requestId: 'r' } }, { status: 409 });
        return Response.json(makeProject({ state: 'active', version: 4 }));
      },
    }, { migrated: ['tasks', 'contacts'] });
    mountDelivery(makeProject({ version: 2 }), 'handover', runtime);

    fireEvent.click(await screen.findByRole('button', { name: 'Accept handover' }));
    expect(await screen.findByText('Project accepted')).toBeTruthy();
    expect(calls.find(call => call.key === 'POST /v1/handovers/h1/decide')?.body).toEqual({
      expectedVersion: 1, decision: 'accept',
    });
    expect(screen.getByRole('button', { name: 'Archive project' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Reopen project' }));
    const form = screen.getByRole('form', { name: 'Reopen project' });
    fireEvent.click(within(form).getByRole('button', { name: 'Reopen project' }));
    expect(await within(form).findByText('A reason is required to reopen the project.')).toBeTruthy();
    fireEvent.change(within(form).getByLabelText('Reason'), { target: { value: 'New scope' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Reopen project' }));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Reopen project' }) === null).toBe(true));
    expect(calls.find(call => call.key === 'POST /v1/projects/p/reopen')?.body).toEqual({
      expectedVersion: 3, reason: 'New scope',
    });
    expect(await screen.findByRole('form', { name: 'Submit handover' })).toBeTruthy();
  });

  it('returns with a reason and keeps the project active for resubmission', async () => {
    const handovers: Record<string, unknown>[] = [pendingHandover({ recipientId: CURRENT_USER })];
    const { runtime, calls } = scriptedRuntime({
      ...readyRoutes(handovers),
      'POST /v1/handovers/h1/decide': body => {
        const input = body as Record<string, unknown>;
        handovers[0] = {
          ...handovers[0], status: 'returned', decisionNote: input.reason ?? null,
          decidedBy: CURRENT_USER, decidedAt: '2026-12-13T00:00:00.000Z', version: 2,
        };
        return Response.json(handovers[0]);
      },
    }, { migrated: ['tasks', 'contacts'] });
    mountDelivery(makeProject({ version: 2 }), 'handover', runtime);

    fireEvent.click(await screen.findByRole('button', { name: 'Return handover' }));
    const form = screen.getByRole('form', { name: 'Return handover' });
    fireEvent.click(within(form).getByRole('button', { name: 'Return handover' }));
    expect(await within(form).findByText('A reason is required to return a handover.')).toBeTruthy();
    fireEvent.change(within(form).getByLabelText('Return reason'), { target: { value: 'Missing proof' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Return handover' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Return handover' }) === null).toBe(true));
    expect(calls.find(call => call.key === 'POST /v1/handovers/h1/decide')?.body).toEqual({
      expectedVersion: 1, decision: 'return', reason: 'Missing proof',
    });
    expect(await screen.findByText(/Missing proof/)).toBeTruthy();
    expect(await screen.findByRole('form', { name: 'Submit handover' })).toBeTruthy();
  });

  it('archives an accepted project and restores it to Accepted with expected versions', async () => {
    const handovers: Record<string, unknown>[] = [
      pendingHandover({ status: 'accepted', decidedBy: CURRENT_USER, decidedAt: '2026-12-13T00:00:00.000Z', version: 2 }),
    ];
    const base = makeProject({ state: 'closed', version: 5 });
    const { runtime, calls } = scriptedRuntime({
      ...readyRoutes(handovers),
      'POST /v1/projects/p/archive': body => {
        expect((body as Record<string, unknown>).expectedVersion).toBe(5);
        return Response.json({ ...base, state: 'archived', version: 6 });
      },
      'POST /v1/projects/p/restore': body => {
        expect((body as Record<string, unknown>).expectedVersion).toBe(6);
        return Response.json({ ...base, state: 'closed', version: 7 });
      },
    }, { migrated: ['tasks', 'contacts'] });
    mountDelivery(base, 'handover', runtime);

    expect(await screen.findByText('Project accepted')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Archive project' }));
    expect((await screen.findAllByText('Archived')).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Restoring returns the project to Accepted/).length).toBeGreaterThan(0);
    expectAbsent(screen.queryByRole('form', { name: 'Submit handover' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Restore project' }));
    expect(await screen.findByText('Project accepted')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Archive project' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reopen project' })).toBeTruthy();
    expectAbsent(screen.queryByRole('form', { name: 'Submit handover' }));
    expect(calls.find(call => call.key === 'POST /v1/projects/p/archive')?.body).toEqual({ expectedVersion: 5 });
    expect(calls.find(call => call.key === 'POST /v1/projects/p/restore')?.body).toEqual({ expectedVersion: 6 });
    expect(calls.some(call => call.key === 'GET /v1/projects/p/controls')).toBe(true);
  });
});
