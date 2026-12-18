import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { resetAllStores } from '../../../../../store/resetRegistry';
import {
  PRODUCT,
  RELEASE,
  RELEASED_RELEASE,
  WORK_ITEM,
  WORK_ITEM_2,
  conflict,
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

describe('ServerCatalog releases', () => {
  it('plans a release draft with explicit work selection and retries with the same key', async () => {
    let releaseState: any[] = [];
    let attempts = 0;
    const { runtime, calls } = runtimeWith({
      'GET /v1/products/p1/releases': () => page(releaseState),
      'GET /v1/work-items?productId=p1': () => page([WORK_ITEM, WORK_ITEM_2]),
      'POST /v1/products/p1/releases': (body) => {
        attempts += 1;
        if (attempts === 1) {
          return new Response(JSON.stringify({ error: { code: 'unavailable', message: 'Try again.', requestId: 'r1' } }), {
            status: 503,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '1' },
          });
        }
        const input = body as Record<string, any>;
        const created = {
          ...RELEASE,
          id: 'r2',
          name: input.name,
          ownerId: input.ownerId,
          plannedOn: input.plannedOn,
          notes: input.notes,
          itemIds: input.itemIds,
          version: 1,
        };
        releaseState = [created];
        return ok(created, 201);
      },
    });
    mountCatalog(PRODUCT, 'releases', runtime);
    fireEvent.click(await screen.findByRole('button', { name: 'Plan release' }));
    const form = screen.getByRole('form', { name: 'Plan release' });
    fireEvent.change(within(form).getByLabelText('Version or release name'), { target: { value: '2.0' } });
    fireEvent.change(within(form).getByLabelText('Planned date'), { target: { value: '2026-12-20' } });
    fireEvent.click(await within(form).findByLabelText(/WRK-1/));
    fireEvent.click(within(form).getByRole('button', { name: 'Create release' }));
    expect(await within(form).findByRole('alert')).toBeTruthy();
    fireEvent.click(within(form).getByRole('button', { name: 'Create release' }));
    await waitFor(() => expect(calls.filter((call) => call.key === 'POST /v1/products/p1/releases')).toHaveLength(2));
    const postCalls = calls.filter((call) => call.key === 'POST /v1/products/p1/releases');
    expect(postCalls[0].headers['idempotency-key']).toBe(postCalls[1].headers['idempotency-key']);
    expect(postCalls[0].body).toEqual(postCalls[1].body);
    expect(postCalls[1].body).toMatchObject({
      name: '2.0',
      plannedOn: '2026-12-20',
      notes: '',
      itemIds: [WORK_ITEM.id],
      ownerId: PRODUCT.ownerId,
    });
  }, 20000);

  it('reviews readiness on the server, refuses stale tokens and renders immutable history', async () => {
    let releaseState: any = { ...RELEASE };
    let reviewCalls = 0;
    let confirmCalls = 0;
    const { runtime, calls } = runtimeWith({
      'GET /v1/products/p1/releases': () => page([releaseState]),
      'GET /v1/releases/r1': () => ok(releaseState),
      'GET /v1/work-items?productId=p1': () => page([WORK_ITEM]),
      'POST /v1/releases/r1/review': (body) => {
        reviewCalls += 1;
        const input = body as { expectedVersion: number };
        if (reviewCalls === 1) {
          return ok({
            releaseId: 'r1',
            version: input.expectedVersion,
            isReady: false,
            blockers: [
              { kind: 'not_done', itemId: WORK_ITEM.id, message: 'Complete this work item before confirming the release.' },
              { kind: 'restricted_access', itemId: null, message: 'One or more release items are no longer accessible.' },
            ],
            reviewToken: null,
          });
        }
        if (input.expectedVersion === 1) {
          return ok({ releaseId: 'r1', version: 1, isReady: true, blockers: [], reviewToken: 'tok-1' });
        }
        return ok({ releaseId: 'r1', version: 2, isReady: true, blockers: [], reviewToken: 'tok-2' });
      },
      'POST /v1/releases/r1/confirm': (body) => {
        confirmCalls += 1;
        if (confirmCalls === 1) {
          releaseState = { ...RELEASE, version: 2 };
          return conflict();
        }
        expect(body).toEqual({ expectedVersion: 2, reviewToken: 'tok-2' });
        return ok(RELEASED_RELEASE);
      },
    });
    mountCatalog(PRODUCT, 'releases', runtime);
    await screen.findByText('1.8');
    fireEvent.click(screen.getByText('1.8'));
    expect(await screen.findByText('Ship export')).toBeTruthy();

    // Blocked review does not offer confirmation or leak hidden item details.
    fireEvent.click(screen.getByRole('button', { name: 'Review release' }));
    expect(await screen.findByText(/Complete this work item before confirming the release/)).toBeTruthy();
    expect(screen.getByText(/no longer accessible/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm release' }) === null).toBe(true);

    // Ready review requires an explicit click to confirm.
    fireEvent.click(screen.getByRole('button', { name: 'Review release' }));
    const confirmButton = await screen.findByRole('button', { name: 'Confirm release' });
    expect(calls.some((call) => call.key === 'POST /v1/releases/r1/confirm')).toBe(false);
    fireEvent.click(confirmButton);
    expect(await screen.findByText(/review is stale/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm release' }) === null).toBe(true);
    expect(screen.queryByText('Frozen export title') === null).toBe(true);

    // Fresh review after the stale token allows confirmation and shows the immutable snapshot.
    fireEvent.click(await screen.findByRole('button', { name: 'Review release' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm release' }));
    expect(await screen.findByText('Release history')).toBeTruthy();
    expect(screen.getByText('Frozen export title')).toBeTruthy();
    expect(screen.getByText('Frozen notes')).toBeTruthy();
    expect(screen.getByText('Work at release')).toBeTruthy();
    expect(screen.getByText('Freeze contract')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit release' }) === null).toBe(true);
    expect(screen.queryByRole('button', { name: 'Confirm release' }) === null).toBe(true);
    expect(screen.queryByRole('button', { name: 'Review release' }) === null).toBe(true);

    const reviews = calls.filter((call) => call.key === 'POST /v1/releases/r1/review');
    expect(reviews.map((call) => call.body.expectedVersion)).toEqual([1, 1, 2]);
    const confirms = calls.filter((call) => call.key === 'POST /v1/releases/r1/confirm');
    expect(confirms).toHaveLength(2);
    expect(confirms[0].body).toEqual({ expectedVersion: 1, reviewToken: 'tok-1' });
    expect(confirms[1].body).toEqual({ expectedVersion: 2, reviewToken: 'tok-2' });
    expect(confirms.every((call) => Boolean(call.headers['idempotency-key']))).toBe(true);
  }, 20000);
});
