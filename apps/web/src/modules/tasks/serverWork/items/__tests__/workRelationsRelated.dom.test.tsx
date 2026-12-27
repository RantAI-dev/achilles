import { afterEach, describe, expect, it } from 'bun:test';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { expectAbsent } from '../../../../../test/expectAbsent';
import { renderServerItems } from './harness';
import {
  DONE_ID,
  EPIC_ID,
  PRODUCT_1,
  PROJECT_1,
  STANDALONE_ID,
  TASK_ID,
} from './mockServer';
import { createRelationsServer, FEATURE_1 } from './workRelationsFixture';

afterEach(() => {
  resetAllStores();
});

function puts(server: ReturnType<typeof createRelationsServer>) {
  return server.requests.filter(
    (req) => req.method === 'PUT' && req.pathname === `/v1/work-items/${TASK_ID}/links`,
  );
}

function relationSearches(server: ReturnType<typeof createRelationsServer>) {
  return server.requests.filter(
    (req) =>
      req.method === 'GET' &&
      req.pathname === '/v1/work-items' &&
      req.search.get('sort') === 'title' &&
      req.search.get('limit') === '10',
  );
}

function seedTask(server: ReturnType<typeof createRelationsServer>, overrides: Record<string, unknown>) {
  Object.assign(server.state.details.get(TASK_ID)!, overrides);
}

describe('related work and duplicate editor mounted in the inspector', () => {
  it('searches authorized items through server pagination independent of list filters', async () => {
    const server = createRelationsServer({ pageSize: 1 });
    renderServerItems(server, { props: { itemId: TASK_ID, projectId: PROJECT_1 } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });

    const input = await within(aside).findByLabelText('Search related work');
    expect(relationSearches(server)).toHaveLength(0);
    fireEvent.change(input, { target: { value: 'WRK' } });
    await waitFor(() => expect(relationSearches(server).length).toBeGreaterThan(0));
    const first = relationSearches(server)[0]!;
    expect(first.search.get('q')).toBe('WRK');
    expect(first.search.get('projectId')).toBeNull();
    expect(first.search.get('teamId')).toBeNull();
    expect(first.search.get('productId')).toBeNull();
    expect(first.search.get('archive')).toBe('exclude');

    expect(
      await within(aside).findByRole('button', { name: 'Add WRK-1 Launch campaign as related' }),
    ).toBeTruthy();
    fireEvent.click(within(aside).getByRole('button', { name: 'Load more work results' }));
    await waitFor(() =>
      expect(relationSearches(server).some((req) => req.search.get('cursor') === '1')).toBe(true),
    );
    expect(
      await within(aside).findByRole('button', { name: 'Add WRK-4 Personal follow-up as related' }),
    ).toBeTruthy();
  });

  it('adds multiple related items, removes one, and preserves every unrelated link set', async () => {
    const server = createRelationsServer();
    seedTask(server, {
      productIds: [PRODUCT_1],
      featureIds: [FEATURE_1],
      blockedByIds: [STANDALONE_ID],
      relatedIds: [],
      duplicateOfId: null,
    });
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });

    const relatedInput = within(aside).getByLabelText('Search related work');
    fireEvent.change(relatedInput, { target: { value: 'Launch' } });
    fireEvent.click(
      await within(aside).findByRole('button', { name: 'Add WRK-1 Launch campaign as related' }),
    );
    await waitFor(() => expect(puts(server)).toHaveLength(1));
    expect(puts(server)[0]!.body).toEqual({
      expectedVersion: 1,
      productIds: [PRODUCT_1],
      featureIds: [FEATURE_1],
      blockedByIds: [STANDALONE_ID],
      relatedIds: [EPIC_ID],
      duplicateOfId: null,
    });
    expect(await within(aside).findByText('Related item added.')).toBeTruthy();

    fireEvent.change(within(aside).getByLabelText('Search related work'), {
      target: { value: 'Ship' },
    });
    fireEvent.click(
      await within(aside).findByRole('button', { name: 'Add WRK-3 Ship brief as related' }),
    );
    await waitFor(() => expect(puts(server)).toHaveLength(2));
    expect(puts(server)[1]!.body).toEqual({
      expectedVersion: 2,
      productIds: [PRODUCT_1],
      featureIds: [FEATURE_1],
      blockedByIds: [STANDALONE_ID],
      relatedIds: [EPIC_ID, DONE_ID],
      duplicateOfId: null,
    });

    fireEvent.click(within(aside).getByRole('button', { name: 'Remove related WRK-1' }));
    await waitFor(() => expect(puts(server)).toHaveLength(3));
    expect(puts(server)[2]!.body).toEqual({
      expectedVersion: 3,
      productIds: [PRODUCT_1],
      featureIds: [FEATURE_1],
      blockedByIds: [STANDALONE_ID],
      relatedIds: [DONE_ID],
      duplicateOfId: null,
    });
    expect(await within(aside).findByText('Related item removed.')).toBeTruthy();
    expect(server.state.details.get(TASK_ID)?.relatedIds).toEqual([DONE_ID]);
  });

  it('opens a linked related item and excludes the current item from candidates', async () => {
    const server = createRelationsServer();
    seedTask(server, { relatedIds: [STANDALONE_ID] });
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });

    const input = within(aside).getByLabelText('Search related work');
    fireEvent.change(input, { target: { value: 'onboarding' } });
    await within(aside).findByText('No matching work to add.');
    expectAbsent(
      within(aside).queryByRole('button', {
        name: 'Add WRK-2 Review onboarding copy as related',
      }),
    );

    const link = await within(aside).findByRole('button', { name: 'WRK-4 Personal follow-up' });
    fireEvent.click(link);
    expect(await screen.findByRole('complementary', { name: 'WRK-4 details' })).toBeTruthy();
  });

  it('keeps hidden related ids and explains refused/retryable candidate search states', async () => {
    const server = createRelationsServer();
    let fail: 'denied' | 'retry' | null = 'denied';
    server.setIntercept((req) => {
      if (
        req.method === 'GET' &&
        req.pathname === '/v1/work-items' &&
        req.search.get('sort') === 'title' &&
        req.search.get('limit') === '10'
      ) {
        if (fail === 'denied') return server.apiError(403, 'permission_denied', 'Permission denied.');
        if (fail === 'retry') return server.apiError(500, 'internal', 'Something went wrong on our side.');
      }
      return null;
    });
    const denied = renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    fireEvent.change(await within(aside).findByLabelText('Search related work'), { target: { value: 'Launch' } });
    expect(await within(aside).findByText('Related work search is unavailable.')).toBeTruthy();
    expectAbsent(within(aside).queryByRole('button', { name: 'Retry related search' }));
    denied.unmount();
    resetAllStores();

    const flaky = createRelationsServer();
    let failing = true;
    flaky.setIntercept((req) => {
      if (
        failing &&
        req.method === 'GET' &&
        req.pathname === '/v1/work-items' &&
        req.search.get('sort') === 'title' &&
        req.search.get('limit') === '10'
      ) {
        return flaky.apiError(500, 'internal', 'Something went wrong on our side.');
      }
      return null;
    });
    renderServerItems(flaky, { props: { itemId: TASK_ID } });
    const flakyAside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    fireEvent.change(await within(flakyAside).findByLabelText('Search related work'), { target: { value: 'Launch' } });
    expect((await within(flakyAside).findAllByText(/Could not search work/)).length).toBeGreaterThan(0);
    failing = false;
    fireEvent.click(within(flakyAside).getByRole('button', { name: 'Retry related search' }));
    expect(
      await within(flakyAside).findByRole('button', {
        name: 'Add WRK-1 Launch campaign as related',
      }),
    ).toBeTruthy();
  });

  it('preserves hidden linked ids when adding another related item', async () => {
    const server = createRelationsServer();
    const hiddenId = '0193b2c4-6666-7666-8666-666666666699';
    seedTask(server, { relatedIds: [hiddenId], productIds: [PRODUCT_1] });
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    expect(await within(aside).findByText('Restricted or unavailable item')).toBeTruthy();

    fireEvent.change(within(aside).getByLabelText('Search related work'), {
      target: { value: 'Ship' },
    });
    fireEvent.click(
      await within(aside).findByRole('button', { name: 'Add WRK-3 Ship brief as related' }),
    );
    await waitFor(() => expect(puts(server)).toHaveLength(1));
    expect(puts(server)[0]!.body).toEqual({
      expectedVersion: 1,
      productIds: [PRODUCT_1],
      featureIds: [],
      blockedByIds: [],
      relatedIds: [hiddenId, DONE_ID],
      duplicateOfId: null,
    });
  });

  it('rejects a stale 409 with an explicit refresh and retries with the new version', async () => {
    const server = createRelationsServer();
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    fireEvent.change(within(aside).getByLabelText('Search related work'), {
      target: { value: 'Ship' },
    });
    const add = await within(aside).findByRole('button', {
      name: 'Add WRK-3 Ship brief as related',
    });
    let conflict = true;
    const initialDetailGets = server.requests.filter(
      (req) => req.method === 'GET' && req.pathname === `/v1/work-items/${TASK_ID}`,
    ).length;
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
    expect(server.state.details.get(TASK_ID)?.relatedIds).toEqual([]);
    expect(puts(server)[0]!.body).toMatchObject({ expectedVersion: 1, relatedIds: [DONE_ID] });

    fireEvent.click(within(aside).getByRole('button', { name: 'Refresh latest' }));
    expect(
      await within(aside).findByText('Latest values loaded. Review your links and try again.'),
    ).toBeTruthy();
    await waitFor(() =>
      expect(
        server.requests.filter(
          (req) => req.method === 'GET' && req.pathname === `/v1/work-items/${TASK_ID}`,
        ).length,
      ).toBeGreaterThan(initialDetailGets),
    );
    fireEvent.click(
      await within(aside).findByRole('button', { name: 'Add WRK-3 Ship brief as related' }),
    );
    await waitFor(() => expect(puts(server)).toHaveLength(2));
    expect(puts(server)[1]!.body).toMatchObject({ expectedVersion: 2, relatedIds: [DONE_ID] });
    expect(server.state.details.get(TASK_ID)?.relatedIds).toEqual([DONE_ID]);
  });

  it('keeps loaded related candidates and retries inline when loading more fails', async () => {
    const server = createRelationsServer({ pageSize: 1 });
    let failNextPage = true;
    server.setIntercept((req) => {
      if (
        failNextPage &&
        req.method === 'GET' &&
        req.pathname === '/v1/work-items' &&
        req.search.get('sort') === 'title' &&
        req.search.get('cursor') === '1'
      ) {
        return server.apiError(500, 'internal', 'Something went wrong on our side.');
      }
      return null;
    });
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });

    fireEvent.change(await within(aside).findByLabelText('Search related work'), {
      target: { value: 'WRK' },
    });
    expect(
      await within(aside).findByRole('button', { name: 'Add WRK-1 Launch campaign as related' }),
    ).toBeTruthy();

    fireEvent.click(within(aside).getByRole('button', { name: 'Load more work results' }));
    const retry = await within(aside).findByRole('button', { name: 'Try again' });
    expect(
      within(aside).getByRole('button', { name: 'Add WRK-1 Launch campaign as related' }),
    ).toBeTruthy();

    failNextPage = false;
    fireEvent.click(retry);
    expect(
      await within(aside).findByRole('button', { name: 'Add WRK-4 Personal follow-up as related' }),
    ).toBeTruthy();
  });
});
