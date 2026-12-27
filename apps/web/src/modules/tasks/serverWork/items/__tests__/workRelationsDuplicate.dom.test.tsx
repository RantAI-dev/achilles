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
import { createRelationsServer, FEATURE_1 } from './workRelationsFixture';

afterEach(() => {
  resetAllStores();
});

function puts(server: ReturnType<typeof createRelationsServer>) {
  return server.requests.filter(
    (req) => req.method === 'PUT' && req.pathname === `/v1/work-items/${TASK_ID}/links`,
  );
}

describe('duplicate link editor mounted in the inspector', () => {
  it('sets and clears one duplicateOf while preserving all other link sets', async () => {
    const server = createRelationsServer();
    Object.assign(server.state.details.get(TASK_ID)!, {
      productIds: [PRODUCT_1],
      featureIds: [FEATURE_1],
      blockedByIds: [STANDALONE_ID],
      relatedIds: [EPIC_ID],
      duplicateOfId: null,
    });
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });

    fireEvent.change(within(aside).getByLabelText('Search duplicate work'), {
      target: { value: 'Ship' },
    });
    fireEvent.click(
      await within(aside).findByRole('button', { name: 'Choose WRK-3 Ship brief as duplicate' }),
    );
    expect(within(aside).getByText('Selected duplicate: WRK-3 · Ship brief')).toBeTruthy();
    fireEvent.click(within(aside).getByRole('button', { name: 'Save duplicate' }));
    await waitFor(() => expect(puts(server)).toHaveLength(1));
    expect(puts(server)[0]!.body).toEqual({
      expectedVersion: 1,
      productIds: [PRODUCT_1],
      featureIds: [FEATURE_1],
      blockedByIds: [STANDALONE_ID],
      relatedIds: [EPIC_ID],
      duplicateOfId: DONE_ID,
    });
    expect(await within(aside).findByText('Duplicate link saved.')).toBeTruthy();

    fireEvent.click(within(aside).getByRole('button', { name: 'Clear duplicate WRK-3' }));
    expect(within(aside).getByText('Duplicate link will be cleared.')).toBeTruthy();
    fireEvent.click(within(aside).getByRole('button', { name: 'Save duplicate' }));
    await waitFor(() => expect(puts(server)).toHaveLength(2));
    expect(puts(server)[1]!.body).toEqual({
      expectedVersion: 2,
      productIds: [PRODUCT_1],
      featureIds: [FEATURE_1],
      blockedByIds: [STANDALONE_ID],
      relatedIds: [EPIC_ID],
      duplicateOfId: null,
    });
    expect(await within(aside).findByText('Duplicate link cleared.')).toBeTruthy();
    expect(server.state.details.get(TASK_ID)?.duplicateOfId).toBeNull();
  });

  it('opens the linked duplicate item', async () => {
    const server = createRelationsServer();
    server.state.details.get(TASK_ID)!.duplicateOfId = EPIC_ID;
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    const link = await within(aside).findByRole('button', { name: 'WRK-1 Launch campaign' });
    fireEvent.click(link);
    expect(await screen.findByRole('complementary', { name: 'WRK-1 details' })).toBeTruthy();
  });

  it('does not offer self and refuses a duplicate cycle before sending a write', async () => {
    const server = createRelationsServer();
    server.state.details.get(DONE_ID)!.duplicateOfId = TASK_ID;
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });

    fireEvent.change(within(aside).getByLabelText('Search duplicate work'), {
      target: { value: 'onboarding' },
    });
    expect(await within(aside).findByText('No matching work.')).toBeTruthy();
    expectAbsent(
      within(aside).queryByRole('button', {
        name: 'Choose WRK-2 Review onboarding copy as duplicate',
      }),
    );

    fireEvent.change(within(aside).getByLabelText('Search duplicate work'), {
      target: { value: 'Ship' },
    });
    fireEvent.click(
      await within(aside).findByRole('button', { name: 'Choose WRK-3 Ship brief as duplicate' }),
    );
    fireEvent.click(within(aside).getByRole('button', { name: 'Save duplicate' }));
    expect(
      await within(aside).findByText(/would create a duplicate cycle/),
    ).toBeTruthy();
    expect(puts(server)).toHaveLength(0);
    expect(server.state.details.get(TASK_ID)?.duplicateOfId).toBeNull();
  });

  it('keeps the duplicate draft on a stale 409, refreshes explicitly, then saves with the new version', async () => {
    const server = createRelationsServer();
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    fireEvent.change(within(aside).getByLabelText('Search duplicate work'), {
      target: { value: 'Ship' },
    });
    fireEvent.click(
      await within(aside).findByRole('button', { name: 'Choose WRK-3 Ship brief as duplicate' }),
    );
    let conflict = true;
    server.setIntercept((req) => {
      if (conflict && req.method === 'PUT' && req.pathname === `/v1/work-items/${TASK_ID}/links`) {
        conflict = false;
        server.state.details.get(TASK_ID)!.version += 1;
        return server.apiError(409, 'conflict', 'The request conflicts with the current state.');
      }
      return null;
    });
    fireEvent.click(within(aside).getByRole('button', { name: 'Save duplicate' }));
    expect(await within(aside).findByText(/Refresh the latest values/)).toBeTruthy();
    expect(within(aside).getByText('Selected duplicate: WRK-3 · Ship brief')).toBeTruthy();
    expect(server.state.details.get(TASK_ID)?.duplicateOfId).toBeNull();

    fireEvent.click(within(aside).getByRole('button', { name: 'Refresh latest' }));
    expect(
      await within(aside).findByText(
        'Latest values loaded. Review your duplicate choice and try again.',
      ),
    ).toBeTruthy();
    expect(within(aside).getByText('Selected duplicate: WRK-3 · Ship brief')).toBeTruthy();
    fireEvent.click(within(aside).getByRole('button', { name: 'Save duplicate' }));
    await waitFor(() => expect(puts(server)).toHaveLength(2));
    expect(puts(server)[0]!.body).toMatchObject({ expectedVersion: 1, duplicateOfId: DONE_ID });
    expect(puts(server)[1]!.body).toMatchObject({ expectedVersion: 2, duplicateOfId: DONE_ID });
    expect(server.state.details.get(TASK_ID)?.duplicateOfId).toBe(DONE_ID);
  });

  it('keeps loaded duplicate candidates and retries inline when loading more fails', async () => {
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

    fireEvent.change(await within(aside).findByLabelText('Search duplicate work'), {
      target: { value: 'WRK' },
    });
    expect(
      await within(aside).findByRole('button', { name: 'Choose WRK-1 Launch campaign as duplicate' }),
    ).toBeTruthy();

    fireEvent.click(within(aside).getByRole('button', { name: 'Load more duplicate results' }));
    const retry = await within(aside).findByRole('button', { name: 'Try again' });
    expect(
      within(aside).getByRole('button', { name: 'Choose WRK-1 Launch campaign as duplicate' }),
    ).toBeTruthy();

    failNextPage = false;
    fireEvent.click(retry);
    expect(
      await within(aside).findByRole('button', { name: 'Choose WRK-4 Personal follow-up as duplicate' }),
    ).toBeTruthy();
  });
});
