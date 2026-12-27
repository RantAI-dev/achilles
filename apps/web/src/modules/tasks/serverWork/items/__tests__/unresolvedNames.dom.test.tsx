import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { personName } from '../people';
import { buildQueryData } from '../rowModel';
import { renderServerItems } from './harness';
import { createMockServer, detailOf, GUEST_ID, MEMBER_ID, TASK_ID } from './mockServer';

const DIRECTORY = '/v1/contacts/directory';

afterEach(() => {
  resetAllStores();
});

function guestWithoutDirectory() {
  const server = createMockServer({ role: 'guest' });
  server.setIntercept((req) =>
    req.pathname === DIRECTORY ? server.apiError(403, 'permission_denied', 'Permission denied.') : null,
  );
  return server;
}

describe('an assignee the directory does not resolve', () => {
  it('is never called unassigned or unknown in the list, board, item, comments or history', async () => {
    const server = guestWithoutDirectory();
    // Their own report outside a project: work of someone else that a guest can read.
    Object.assign(server.state.details.get(TASK_ID)!, { projectId: null, reporterId: GUEST_ID });
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    const assignee = (await within(aside).findByLabelText('Assignee')) as HTMLSelectElement;
    expect(assignee.selectedOptions[0]!.textContent).toBe('Name not available');
    const comment = (await within(aside).findByText('Please double-check the pricing copy.')).closest('li')!;
    expect(within(comment).getByText('Name not available')).toBeTruthy();
    await waitFor(() => expect(within(aside).getAllByText('Name not available').length).toBeGreaterThan(2));
    expectAbsent(screen.queryByText('Unknown user'));
    expect(screen.getAllByTitle('Name not available').length).toBeGreaterThan(0);

    await userEvent.setup().click(screen.getByRole('button', { name: 'Board' }));
    await screen.findByRole('button', { name: 'WRK-2 Review onboarding copy' });
    await waitFor(() => expect(screen.getByRole('region', { name: 'To do' }).textContent).toContain('Name not available'));
    expectAbsent(screen.queryByText('Unknown user'));
  });

  it('claims nothing while the directory is still loading', async () => {
    const server = createMockServer();
    server.setIntercept((req) => (req.pathname === DIRECTORY ? new Promise<Response>(() => {}) : null));
    renderServerItems(server);
    await screen.findByText('Review onboarding copy');
    await waitFor(() => expect(screen.getAllByTitle('Loading name…').length).toBeGreaterThan(0));
    expectAbsent(screen.queryByTitle('Name not available'));
    expectAbsent(screen.queryByTitle('Unknown user'));
  });

  it('keeps unassigned for no id, and offers no raw id as a filter choice', () => {
    expect(personName([], null)).toBe('Unassigned');
    expect(personName([], MEMBER_ID)).toBe('Name not available');
    const { context } = buildQueryData(
      [detailOf('one', 'OPS-1', { assigneeId: MEMBER_ID }) as never],
      { projects: [], products: [], teams: [], people: [] },
      'viewer',
      '2026-12-30',
    );
    expect(context.options?.assignee).toEqual([{ value: MEMBER_ID, label: 'Name not available' }]);
  });
});
