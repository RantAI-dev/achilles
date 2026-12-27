import { afterEach, describe, expect, it } from 'bun:test';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { expectAbsent } from '../../../../../test/expectAbsent';
import { renderServerItems } from './harness';
import {
  DONE_ID,
  EPIC_ID,
  PRODUCT_1,
  STANDALONE_ID,
  TASK_ID,
} from './mockServer';
import {
  createRelationsServer,
  FEATURE_1,
  FEATURE_2,
} from './workRelationsFixture';

afterEach(() => {
  resetAllStores();
});

function puts(server: ReturnType<typeof createRelationsServer>) {
  return server.requests.filter(
    (req) => req.method === 'PUT' && req.pathname === `/v1/work-items/${TASK_ID}/links`,
  );
}

function featureSearches(server: ReturnType<typeof createRelationsServer>) {
  return server.requests.filter(
    (req) =>
      req.method === 'GET' && req.pathname === `/v1/products/${PRODUCT_1}/features`,
  );
}

function seedTask(server: ReturnType<typeof createRelationsServer>, overrides: Record<string, unknown>) {
  Object.assign(server.state.details.get(TASK_ID)!, overrides);
}

describe('feature links editor mounted in the inspector', () => {
  it('adds and removes features through product search while preserving every other link set', async () => {
    const server = createRelationsServer();
    seedTask(server, {
      productIds: [PRODUCT_1],
      featureIds: [FEATURE_2],
      blockedByIds: [DONE_ID],
      relatedIds: [EPIC_ID],
      duplicateOfId: null,
    });
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });

    expect(await within(aside).findByText('Audit log')).toBeTruthy();
    expect(((within(aside).getByLabelText('Feature product') as HTMLSelectElement).value)).toBe(
      PRODUCT_1,
    );
    const productsRequest = server.requests.find(
      (req) => req.method === 'GET' && req.pathname === `/v1/products/${PRODUCT_1}/features`,
    );
    expect(productsRequest).toBeTruthy();
    expect(productsRequest!.search.get('limit')).toBe('10');

    fireEvent.change(within(aside).getByLabelText('Search features'), {
      target: { value: 'SSO' },
    });
    fireEvent.click(
      await within(aside).findByRole('button', { name: 'Add feature Unified SSO' }),
    );
    await waitFor(() => expect(puts(server)).toHaveLength(1));
    expect(puts(server)[0]!.body).toEqual({
      expectedVersion: 1,
      productIds: [PRODUCT_1],
      featureIds: [FEATURE_2, FEATURE_1],
      blockedByIds: [DONE_ID],
      relatedIds: [EPIC_ID],
      duplicateOfId: null,
    });
    expect(await within(aside).findByText('Feature link added.')).toBeTruthy();
    expect(await within(aside).findAllByText('Unified SSO')).toBeTruthy();

    fireEvent.click(within(aside).getByRole('button', { name: 'Remove feature Audit log' }));
    await waitFor(() => expect(puts(server)).toHaveLength(2));
    expect(puts(server)[1]!.body).toEqual({
      expectedVersion: 2,
      productIds: [PRODUCT_1],
      featureIds: [FEATURE_1],
      blockedByIds: [DONE_ID],
      relatedIds: [EPIC_ID],
      duplicateOfId: null,
    });
    expect(await within(aside).findByText('Feature link removed.')).toBeTruthy();
    expect(server.state.details.get(TASK_ID)?.featureIds).toEqual([FEATURE_1]);
  });

  it('paginates feature search, handles empty matches and hides unrelated list filters', async () => {
    const server = createRelationsServer({ featurePageSize: 1 });
    seedTask(server, { productIds: [PRODUCT_1], featureIds: [] });
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    expect(
      await within(aside).findByRole('button', { name: 'Add feature Unified SSO' }),
    ).toBeTruthy();
    fireEvent.click(within(aside).getByRole('button', { name: 'Load more feature results' }));
    await waitFor(() =>
      expect(featureSearches(server).some((req) => req.search.get('cursor') === '1')).toBe(true),
    );
    expect(
      await within(aside).findByRole('button', { name: 'Add feature Audit log' }),
    ).toBeTruthy();

    fireEvent.change(within(aside).getByLabelText('Search features'), {
      target: { value: 'no-such-feature' },
    });
    expect(await within(aside).findByText('No matching features to add.')).toBeTruthy();
  });

  it('shows denied and retryable feature search states with a safe retry', async () => {
    const deniedServer = createRelationsServer();
    seedTask(deniedServer, { productIds: [PRODUCT_1], featureIds: [] });
    deniedServer.setIntercept((req) =>
      req.method === 'GET' && req.pathname === `/v1/products/${PRODUCT_1}/features`
        ? deniedServer.apiError(403, 'permission_denied', 'Permission denied.')
        : null,
    );
    const denied = renderServerItems(deniedServer, { props: { itemId: TASK_ID } });
    const deniedAside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    expect(await within(deniedAside).findByText('Feature search is unavailable.')).toBeTruthy();
    expectAbsent(within(deniedAside).queryByRole('button', { name: 'Retry feature search' }));
    denied.unmount();
    resetAllStores();

    const flaky = createRelationsServer();
    seedTask(flaky, { productIds: [PRODUCT_1], featureIds: [] });
    let fail = true;
    flaky.setIntercept((req) => {
      if (
        fail &&
        req.method === 'GET' &&
        req.pathname === `/v1/products/${PRODUCT_1}/features`
      ) {
        return flaky.apiError(500, 'internal', 'Something went wrong on our side.');
      }
      return null;
    });
    renderServerItems(flaky, { props: { itemId: TASK_ID } });
    const flakyAside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    expect(await within(flakyAside).findByText(/Could not search features/)).toBeTruthy();
    fail = false;
    fireEvent.click(within(flakyAside).getByRole('button', { name: 'Retry feature search' }));
    expect(
      await within(flakyAside).findByRole('button', { name: 'Add feature Unified SSO' }),
    ).toBeTruthy();
  });

  it('supports an empty feature catalog and preserves feature links on stale conflict refresh', async () => {
    const empty = createRelationsServer({ features: [] });
    seedTask(empty, { productIds: [PRODUCT_1], featureIds: [] });
    const emptyView = renderServerItems(empty, { props: { itemId: TASK_ID } });
    const emptyAside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    expect(await within(emptyAside).findByText('No matching features to add.')).toBeTruthy();
    emptyView.unmount();
    resetAllStores();

    const server = createRelationsServer();
    seedTask(server, {
      productIds: [PRODUCT_1],
      featureIds: [],
      blockedByIds: [STANDALONE_ID],
    });
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    fireEvent.change(within(aside).getByLabelText('Search features'), {
      target: { value: 'SSO' },
    });
    const add = await within(aside).findByRole('button', { name: 'Add feature Unified SSO' });
    let conflict = true;
    server.setIntercept((req) => {
      if (conflict && req.method === 'PUT' && req.pathname === `/v1/work-items/${TASK_ID}/links`) {
        conflict = false;
        server.state.details.get(TASK_ID)!.version += 1;
        return server.apiError(409, 'conflict', 'The request conflicts with the current state.');
      }
      return null;
    });
    fireEvent.click(add);
    expect(await within(aside).findByText(/Refresh the latest values/)).toBeTruthy();
    expect(server.state.details.get(TASK_ID)?.featureIds).toEqual([]);
    fireEvent.click(within(aside).getByRole('button', { name: 'Refresh latest' }));
    expect(
      await within(aside).findByText(
        'Latest values loaded. Review your feature links and try again.',
      ),
    ).toBeTruthy();
    fireEvent.click(
      await within(aside).findByRole('button', { name: 'Add feature Unified SSO' }),
    );
    await waitFor(() => expect(puts(server)).toHaveLength(2));
    expect(puts(server)[1]!.body).toMatchObject({
      expectedVersion: 2,
      productIds: [PRODUCT_1],
      featureIds: [FEATURE_1],
      blockedByIds: [STANDALONE_ID],
    });
  });

  it('keeps loaded features and products on next-page failure and retries inline', async () => {
    const server = createRelationsServer({ featurePageSize: 1 });
    seedTask(server, { productIds: [PRODUCT_1], featureIds: [] });
    const PRODUCT_2 = '0193b2c4-4444-7444-8444-444444444442';
    let failFeatureNext = true;
    let failProductNext = true;
    server.setIntercept((req) => {
      if (
        failFeatureNext &&
        req.method === 'GET' &&
        req.pathname === `/v1/products/${PRODUCT_1}/features` &&
        req.search.get('cursor') === '1'
      ) {
        return server.apiError(500, 'internal', 'Something went wrong on our side.');
      }
      if (req.method === 'GET' && req.pathname === '/v1/products') {
        if (!req.search.get('cursor')) {
          return server.json({
            data: [{ id: PRODUCT_1, name: 'Achilles', status: 'active' }],
            nextCursor: '1',
          });
        }
        if (failProductNext) {
          return server.apiError(500, 'internal', 'Something went wrong on our side.');
        }
        return server.json({
          data: [{ id: PRODUCT_2, name: 'Helios', status: 'active' }],
          nextCursor: null,
        });
      }
      return null;
    });

    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    expect(
      await within(aside).findByRole('button', { name: 'Add feature Unified SSO' }),
    ).toBeTruthy();

    fireEvent.click(within(aside).getByRole('button', { name: 'Load more feature results' }));
    const retryFeatures = await within(aside).findByRole('button', { name: 'Try again' });
    expect(within(aside).getByRole('button', { name: 'Add feature Unified SSO' })).toBeTruthy();

    failFeatureNext = false;
    fireEvent.click(retryFeatures);
    expect(
      await within(aside).findByRole('button', { name: 'Add feature Audit log' }),
    ).toBeTruthy();

    fireEvent.click(within(aside).getByRole('button', { name: 'Load more feature products' }));
    const retryButtons = await within(aside).findAllByRole('button', { name: 'Try again' });
    expect(retryButtons.length).toBeGreaterThan(0);
    expect(within(aside).getByRole('option', { name: 'Achilles' })).toBeTruthy();

    failProductNext = false;
    fireEvent.click(retryButtons[0]!);
    expect(await within(aside).findByRole('option', { name: 'Helios' })).toBeTruthy();
    expect(within(aside).getByRole('checkbox', { name: 'Helios' })).toBeTruthy();
  });
});
