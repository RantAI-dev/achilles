import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { renderServerItems } from './harness';
import { createMockServer, MEMBER_ID, OWNER_ID, TASK_ID } from './mockServer';

afterEach(() => {
  resetAllStores();
});

function calls(server: ReturnType<typeof createMockServer>, method: string, path: string) {
  return server.requests.filter((req) => req.method === method && req.pathname === path);
}

describe('API-mode Work approval gates', () => {
  it('requests approval through the API and renders the returned gate', async () => {
    const server = createMockServer();
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    expect(await within(aside).findByText('No approval gates requested.')).toBeTruthy();

    fireEvent.click(within(aside).getByRole('button', { name: 'Request approval' }));
    const select = within(aside).getByLabelText('Approver') as HTMLSelectElement;
    // The reporter cannot nominate themselves as approver.
    expect([...select.options].map((option) => option.value)).not.toContain(OWNER_ID);
    fireEvent.change(select, {
      target: { value: MEMBER_ID },
    });
    fireEvent.click(within(aside).getByRole('button', { name: 'Send approval request' }));

    await waitFor(() =>
      expect(calls(server, 'POST', `/v1/work-items/${TASK_ID}/approval-requests`)).toHaveLength(1),
    );
    const request = calls(server, 'POST', `/v1/work-items/${TASK_ID}/approval-requests`)[0]!;
    expect(request.body).toEqual({
      expectedVersion: 1,
      approverId: MEMBER_ID,
      stepName: 'Approval',
    });
    expect(request.headers['idempotency-key']).toBeTruthy();

    expect(await within(aside).findByText('Pending decision')).toBeTruthy();
    expect(await within(aside).findByText(/REQ-\d+ · rev 1/)).toBeTruthy();
    expect(within(aside).getAllByText('Jordan Member').length).toBeGreaterThan(0);
    expect(await within(aside).findByText(/Approval requested · REQ-/)).toBeTruthy();
    expect(server.state.approvalLinks.get(TASK_ID)).toHaveLength(1);
    expect(server.state.approvalLinks.get(TASK_ID)?.[0]?.approverId).toBe(MEMBER_ID);
  });

  it('does not simulate success when the server refuses the request', async () => {
    const server = createMockServer();
    server.setIntercept((req) =>
      req.method === 'POST' && req.pathname === `/v1/work-items/${TASK_ID}/approval-requests`
        ? server.apiError(403, 'permission_denied', 'Permission denied.')
        : null,
    );
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    await within(aside).findByText('No approval gates requested.');

    fireEvent.click(within(aside).getByRole('button', { name: 'Request approval' }));
    fireEvent.change(within(aside).getByLabelText('Approver'), {
      target: { value: MEMBER_ID },
    });
    fireEvent.click(within(aside).getByRole('button', { name: 'Send approval request' }));

    expect(await within(aside).findByRole('alert')).toBeTruthy();
    expectAbsent(within(aside).queryByText(/Approval requested/));
    expect(within(aside).getByText('No approval gates requested.')).toBeTruthy();
    expect(server.state.details.get(TASK_ID)?.version).toBe(1);
  });
});
