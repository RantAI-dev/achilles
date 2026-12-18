import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { resetAllStores } from '../../../../../store/resetRegistry';
import {
  AREA,
  AREA_2,
  CHILD_FEATURE,
  FEATURE_DETAIL,
  PRODUCT,
  PROJECT,
  ROOT_FEATURE,
  WORK_ITEM,
  WORK_ITEM_2,
  conflict,
  mountCatalog,
  ok,
  page,
  runtimeWith,
  workDetail,
} from './harness';

afterEach(() => {
  cleanup();
  resetAllStores();
  window.history.replaceState(null, '', '/tasks');
});

describe('ServerCatalog catalog', () => {
  it('browses two levels, records specs and decisions, links work, and recovers from edit conflicts', async () => {
    let featureVersion = 1;
    let featureName = ROOT_FEATURE.name;
    let patchAttempts = 0;
    const documents: any[] = [];
    const decisions: any[] = [];
    const workDetails = new Map<string, any>([
      [WORK_ITEM.id, workDetail(WORK_ITEM, [ROOT_FEATURE.id])],
      [WORK_ITEM_2.id, workDetail(WORK_ITEM_2, ['other-feature'])],
    ]);
    let areaCreateAttempts = 0;

    const { runtime, calls } = runtimeWith({
      'GET /v1/products/p1/areas': () => page([AREA]),
      'POST /v1/products/p1/areas': (body) => {
        areaCreateAttempts += 1;
        if (areaCreateAttempts === 1) return new Response(JSON.stringify({ error: { code: 'unavailable', message: 'Try again.', requestId: 'r1' } }), { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } });
        return ok({ ...AREA_2, id: 'a3', name: (body as { name: string }).name }, 201);
      },
      'GET /v1/products/p1/features': () => page([ROOT_FEATURE, CHILD_FEATURE]),
      'POST /v1/products/p1/features': (body) => {
        const input = body as { name: string; areaId: string; parentId: string | null };
        return ok({ ...FEATURE_DETAIL, id: 'f3', name: input.name, areaId: input.areaId, parentId: input.parentId, subfeatureIds: [], linkedWorkItemIds: [], documents: [], decisions: [] }, 201);
      },
      'GET /v1/features/f3': () => ok({ ...FEATURE_DETAIL, id: 'f3', name: 'Calendar', subfeatureIds: [], linkedWorkItemIds: [], documents: [], decisions: [] }),
      'GET /v1/work-items?featureId=f3': () => page([]),
      'GET /v1/features/f1': () =>
        ok({
          ...FEATURE_DETAIL,
          name: featureName,
          version: featureVersion,
          documents,
          decisions,
          linkedWorkItemIds: workDetails.get(WORK_ITEM.id)?.featureIds.includes(ROOT_FEATURE.id) ? [WORK_ITEM.id] : [],
        }),
      'PATCH /v1/features/f1': (body) => {
        patchAttempts += 1;
        const input = body as { expectedVersion: number; name?: string };
        if (patchAttempts === 1) {
          featureVersion = 2;
          featureName = 'Work changed elsewhere';
          return conflict();
        }
        if (input.expectedVersion !== featureVersion) return conflict();
        featureName = input.name ?? featureName;
        featureVersion += 1;
        return ok({ ...FEATURE_DETAIL, name: featureName, version: featureVersion, documents, decisions });
      },
      'POST /v1/features/f1/decisions': (body) => {
        const decision = {
          id: 'd1',
          featureId: ROOT_FEATURE.id,
          actorId: ROOT_FEATURE.ownerId,
          createdAt: '2026-12-05T08:00:00.000Z',
          isSuperseded: false,
          ...(body as object),
        };
        decisions.push(decision);
        return ok(decision, 201);
      },
      'POST /v1/features/f1/documents': (body) => {
        const doc = {
          id: 'doc1',
          featureId: ROOT_FEATURE.id,
          createdBy: ROOT_FEATURE.ownerId,
          createdAt: '2026-12-05T08:00:00.000Z',
          ...(body as object),
        };
        documents.push(doc);
        return ok(doc, 201);
      },
      'GET /v1/work-items?featureId=f1&featureId=f2': () =>
        page(workDetails.get(WORK_ITEM.id)?.featureIds.includes(ROOT_FEATURE.id) ? [WORK_ITEM] : []),
      'GET /v1/work-items?productId=p1': () => page([WORK_ITEM, WORK_ITEM_2]),
      'GET /v1/work-items/w1': () => ok(workDetails.get(WORK_ITEM.id)),
      'GET /v1/work-items/w2': () => ok(workDetails.get(WORK_ITEM_2.id)),
      'PUT /v1/work-items/w2/links': (body) => {
        const input = body as { expectedVersion: number; featureIds: string[] };
        const updated = { ...workDetails.get(WORK_ITEM_2.id), ...input, version: input.expectedVersion + 1 };
        workDetails.set(WORK_ITEM_2.id, updated);
        return ok(updated);
      },
      'PUT /v1/work-items/w1/links': (body) => {
        const input = body as { expectedVersion: number; featureIds: string[] };
        const updated = { ...workDetails.get(WORK_ITEM.id), ...input, version: input.expectedVersion + 1 };
        workDetails.set(WORK_ITEM.id, updated);
        return ok(updated);
      },
    });

    mountCatalog(PRODUCT, 'catalog', runtime);

    expect(await screen.findByText('Task Management')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Work' }));
    expect(screen.queryByText('Task Management') === null).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Expand Work' }));
    expect(await screen.findByText('Task Management')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Open Work' }));
    expect(await screen.findByText('Coordinate delivery across departments.')).toBeTruthy();
    expect(await screen.findByText('WRK-1')).toBeTruthy();

    // Decision and specification records.
    fireEvent.click(screen.getByRole('button', { name: 'Add decision' }));
    const decisionForm = screen.getByRole('form', { name: 'Record decision' });
    fireEvent.change(within(decisionForm).getByLabelText('Decision title'), { target: { value: 'Use two-level hierarchy' } });
    fireEvent.change(within(decisionForm).getByLabelText('Reason and trade-offs'), { target: { value: 'Matches product taxonomy' } });
    fireEvent.click(within(decisionForm).getByRole('button', { name: 'Save decision' }));
    expect(await screen.findByText('Use two-level hierarchy')).toBeTruthy();
    const decisionCall = calls.find((call) => call.key === 'POST /v1/features/f1/decisions');
    expect(decisionCall?.body).toEqual({ title: 'Use two-level hierarchy', reason: 'Matches product taxonomy', supersedesId: null });
    expect(decisionCall?.headers['idempotency-key']).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Add specification' }));
    const docForm = screen.getByRole('form', { name: 'Add specification' });
    fireEvent.change(within(docForm).getByLabelText('Document source ID'), { target: { value: 'asset-1' } });
    fireEvent.change(within(docForm).getByLabelText('Title'), { target: { value: 'RFC-1' } });
    fireEvent.change(within(docForm).getByLabelText('Revision'), { target: { value: 'r1' } });
    fireEvent.click(within(docForm).getByRole('button', { name: 'Link specification' }));
    expect(await screen.findByText('RFC-1')).toBeTruthy();
    expect(calls.find((call) => call.key === 'POST /v1/features/f1/documents')?.body).toEqual({
      sourceId: 'asset-1',
      title: 'RFC-1',
      revision: 'r1',
    });

    // Feature attribution preserves other links.
    fireEvent.click(screen.getByRole('button', { name: 'Link work' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Link WRK-2' }));
    await waitFor(() => expect(calls.some((call) => call.key === 'PUT /v1/work-items/w2/links')).toBe(true));
    expect(calls.find((call) => call.key === 'PUT /v1/work-items/w2/links')?.body).toMatchObject({
      expectedVersion: 1,
      productIds: [PRODUCT.id],
      featureIds: ['other-feature', ROOT_FEATURE.id],
      blockedByIds: [],
      relatedIds: ['w2'],
      duplicateOfId: null,
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Unlink WRK-1' }));
    await waitFor(() => expect(calls.some((call) => call.key === 'PUT /v1/work-items/w1/links')).toBe(true));
    expect(calls.find((call) => call.key === 'PUT /v1/work-items/w1/links')?.body).toMatchObject({
      expectedVersion: 3,
      productIds: [PRODUCT.id],
      featureIds: [],
      relatedIds: ['w2'],
    });

    // Edit conflict reloads the latest version and preserves the draft.
    fireEvent.click(screen.getByRole('button', { name: 'Edit feature' }));
    const editForm = screen.getByRole('form', { name: 'Edit feature' });
    fireEvent.change(within(editForm).getByLabelText('Feature name'), { target: { value: 'Work Core' } });
    fireEvent.click(within(editForm).getByRole('button', { name: 'Save feature' }));
    expect(await within(editForm).findByText(/This feature changed/)).toBeTruthy();
    expect((within(editForm).getByLabelText('Feature name') as HTMLInputElement).value).toBe('Work Core');
    fireEvent.click(within(editForm).getByRole('button', { name: 'Save feature' }));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Edit feature' }) === null).toBe(true));
    const patches = calls.filter((call) => call.key === 'PATCH /v1/features/f1');
    expect(patches).toHaveLength(2);
    expect(patches[0].body.expectedVersion).toBe(1);
    expect(patches[1].body).toMatchObject({ expectedVersion: 2, name: 'Work Core' });

    // New area retries with the same idempotency key for the same body; feature creation selects the new feature.
    fireEvent.click(screen.getByRole('button', { name: 'Back to catalog' }));
    expect(await screen.findByRole('button', { name: 'New area' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'New area' }));
    const areaForm = screen.getByRole('form', { name: 'New area' });
    fireEvent.change(within(areaForm).getByLabelText('Area name'), { target: { value: 'Billing' } });
    fireEvent.click(within(areaForm).getByRole('button', { name: 'Create area' }));
    await waitFor(() => expect(within(areaForm).getByRole('alert')).toBeTruthy());
    fireEvent.click(within(areaForm).getByRole('button', { name: 'Create area' }));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'New area' }) === null).toBe(true));
    const areaCalls = calls.filter((call) => call.key === 'POST /v1/products/p1/areas');
    expect(areaCalls).toHaveLength(2);
    expect(areaCalls[0].headers['idempotency-key']).toBe(areaCalls[1].headers['idempotency-key']);
    expect(areaCalls[0].body).toEqual(areaCalls[1].body);

    fireEvent.click(screen.getByRole('button', { name: 'New feature' }));
    const featureForm = screen.getByRole('form', { name: 'New feature' });
    fireEvent.change(within(featureForm).getByLabelText('Feature name'), { target: { value: 'Calendar' } });
    fireEvent.click(within(featureForm).getByRole('button', { name: 'Create feature' }));
    await waitFor(() => expect(calls.some((call) => call.key === 'POST /v1/products/p1/features')).toBe(true));
    expect(calls.find((call) => call.key === 'POST /v1/products/p1/features')?.body).toMatchObject({
      name: 'Calendar',
      areaId: AREA.id,
      parentId: null,
      ownerId: ROOT_FEATURE.ownerId,
      stage: 'planned',
    });
    expect(calls.find((call) => call.key === 'POST /v1/products/p1/features')?.headers['idempotency-key']).toBeTruthy();
  }, 20000);

  it('keeps projects scoped to explicit product links and navigates to the project', async () => {
    const { runtime } = runtimeWith({
      'GET /v1/projects': () => page([PROJECT]),
      'GET /v1/projects/prj1/product-links': () =>
        page([{ id: 'pl1', productId: PRODUCT.id, mode: 'selected', itemIds: [WORK_ITEM.id] }]),
    });
    const { destinations } = mountCatalog(PRODUCT, 'projects', runtime);
    expect(await screen.findByText('Q4 Launch')).toBeTruthy();
    expect(await screen.findByText(/Selected · 1/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Q4 Launch' }));
    expect(destinations).toContainEqual({ kind: 'project', id: 'prj1', tab: 'overview' });
  }, 20000);
});
