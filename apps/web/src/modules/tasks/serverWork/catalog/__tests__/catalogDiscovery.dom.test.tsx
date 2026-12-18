import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { resetAllStores } from '../../../../../store/resetRegistry';
import {
  EVIDENCE,
  OPPORTUNITY,
  PRODUCT,
  PROJECT,
  ROOT_FEATURE,
  WORK_ITEM,
  mountCatalog,
  ok,
  page,
  runtimeWith,
} from './harness';

afterEach(() => {
  cleanup();
  resetAllStores();
  window.history.replaceState(null, '', '/tasks');
});

describe('ServerCatalog discovery and roadmap', () => {
  it('retries feedback with the same key, records evidence and prioritizes links', async () => {
    let createAttempts = 0;
    let opportunities = [OPPORTUNITY];
    const evidenceRows = [EVIDENCE];
    const { runtime, calls } = runtimeWith({
      'GET /v1/products/p1/opportunities': () => page(opportunities),
      'POST /v1/products/p1/opportunities': (body) => {
        createAttempts += 1;
        if (createAttempts === 1) {
          return new Response(JSON.stringify({ error: { code: 'unavailable', message: 'Try again.', requestId: 'r1' } }), {
            status: 503,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '1' },
          });
        }
        const input = body as Record<string, unknown>;
        const created = {
          ...OPPORTUNITY,
          problem: String(input.problem),
          evidenceContext: String(input.evidenceContext ?? ''),
          sourceSummary: String(input.sourceSummary ?? ''),
          priority: String(input.priority),
          horizon: String(input.horizon),
          rank: Number(input.rank),
          featureIds: input.featureIds as string[],
          projectIds: input.projectIds as string[],
          requiredItemIds: input.requiredItemIds as string[],
          evidenceCount: 0,
        };
        opportunities = [created];
        return ok(created, 201);
      },
      'GET /v1/products/p1/features': () => page([ROOT_FEATURE]),
      'GET /v1/work-items?productId=p1': () => page([WORK_ITEM]),
      'GET /v1/projects': () => page([PROJECT]),
      'GET /v1/opportunities/o1/evidence': () => page(evidenceRows),
      'POST /v1/opportunities/o1/evidence': (body) => {
        const row = {
          ...EVIDENCE,
          id: 'ev2',
          sourceKind: (body as { sourceKind: string }).sourceKind,
          senderLabel: (body as { senderLabel?: string }).senderLabel ?? '',
          summary: (body as { summary: string }).summary,
        };
        evidenceRows.push(row);
        return ok(row, 201);
      },
      'PATCH /v1/opportunities/o1': (body) => {
        const input = body as Record<string, unknown>;
        const updated = {
          ...opportunities[0],
          ...input,
          version: Number(input.expectedVersion) + 1,
        };
        opportunities = [updated];
        return ok(updated);
      },
    });

    mountCatalog(PRODUCT, 'discovery', runtime);
    expect(await screen.findByText('Customers cannot export reports')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add feedback' }));
    const createForm = screen.getByRole('form', { name: 'Add feedback' });
    fireEvent.change(within(createForm).getByLabelText('Customer problem'), { target: { value: 'Mobile export is missing' } });
    fireEvent.change(within(createForm).getByLabelText('Evidence context'), { target: { value: 'Two enterprise calls' } });
    fireEvent.change(within(createForm).getByLabelText('Priority'), { target: { value: 'high' } });
    fireEvent.change(within(createForm).getByLabelText('Roadmap horizon'), { target: { value: 'now' } });
    fireEvent.change(within(createForm).getByLabelText('Rank'), { target: { value: '2' } });
    fireEvent.click(await within(createForm).findByLabelText('Work'));
    fireEvent.click(within(createForm).getByRole('button', { name: 'Save feedback' }));
    expect(await within(createForm).findByRole('alert')).toBeTruthy();
    fireEvent.click(within(createForm).getByRole('button', { name: 'Save feedback' }));
    await waitFor(() => expect(calls.filter((call) => call.key === 'POST /v1/products/p1/opportunities')).toHaveLength(2));
    const createCalls = calls.filter((call) => call.key === 'POST /v1/products/p1/opportunities');
    expect(createCalls[0].headers['idempotency-key']).toBe(createCalls[1].headers['idempotency-key']);
    expect(createCalls[0].body).toEqual(createCalls[1].body);
    expect(createCalls[1].body).toMatchObject({
      problem: 'Mobile export is missing',
      priority: 'high',
      horizon: 'now',
      rank: 2,
      featureIds: [ROOT_FEATURE.id],
      requiredItemIds: [],
      ensureDirectProductLinks: false,
    });

    // Detail dialog opens from the created record.
    expect((await screen.findAllByText('Mobile export is missing')).length).toBeGreaterThan(0);
    expect(await screen.findByText('Requested CSV export')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Add evidence' }));
    const evidenceForm = screen.getByRole('form', { name: 'Add evidence' });
    fireEvent.change(within(evidenceForm).getByLabelText('Summary'), { target: { value: 'Enterprise call note' } });
    fireEvent.click(within(evidenceForm).getByRole('button', { name: 'Save evidence' }));
    await waitFor(() => expect(calls.some((call) => call.key === 'POST /v1/opportunities/o1/evidence')).toBe(true));
    const evidenceCall = calls.find((call) => call.key === 'POST /v1/opportunities/o1/evidence');
    expect(evidenceCall?.body).toEqual({ sourceKind: 'manual', senderLabel: '', summary: 'Enterprise call note' });
    expect(evidenceCall?.headers['idempotency-key']).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Prioritize and link' }));
    const prioritizeForm = screen.getByRole('form', { name: 'Prioritize and link' });
    fireEvent.change(within(prioritizeForm).getByLabelText('Priority'), { target: { value: 'high' } });
    fireEvent.change(within(prioritizeForm).getByLabelText('Roadmap horizon'), { target: { value: 'later' } });
    fireEvent.change(within(prioritizeForm).getByLabelText('Rank'), { target: { value: '5' } });
    fireEvent.click(within(prioritizeForm).getByRole('button', { name: 'Save prioritization' }));
    await waitFor(() => expect(calls.some((call) => call.key === 'PATCH /v1/opportunities/o1')).toBe(true));
    expect(calls.find((call) => call.key === 'PATCH /v1/opportunities/o1')?.body).toMatchObject({
      expectedVersion: 1,
      priority: 'high',
      horizon: 'later',
      rank: 5,
      stage: 'discovery',
      featureIds: [ROOT_FEATURE.id],
      projectIds: [],
      requiredItemIds: [],
    });
  }, 20000);

  it('renders roadmap lanes, deferred and released opportunities', async () => {
    const now = { ...OPPORTUNITY, id: 'o-now', problem: 'Now opportunity', horizon: 'now', priority: 'urgent' };
    const later = { ...OPPORTUNITY, id: 'o-later', problem: 'Later opportunity', horizon: 'later' };
    const deferred = { ...OPPORTUNITY, id: 'o-deferred', problem: 'Deferred opportunity', stage: 'deferred', stageReason: 'Wait for Q1' };
    const released = { ...OPPORTUNITY, id: 'o-released', problem: 'Released opportunity', stage: 'released', evidenceCount: 2 };
    const { runtime } = runtimeWith({
      'GET /v1/products/p1/opportunities': () => page([now, later, deferred, released]),
    });
    mountCatalog(PRODUCT, 'roadmap', runtime);
    expect(await screen.findByText('Now opportunity')).toBeTruthy();
    expect(screen.getByText('Later opportunity')).toBeTruthy();
    expect(screen.getByText('Deferred opportunity')).toBeTruthy();
    expect(screen.getByText('Released opportunity')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Now lane' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Deferred opportunities' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Released opportunities' })).toBeTruthy();
  }, 20000);
});
