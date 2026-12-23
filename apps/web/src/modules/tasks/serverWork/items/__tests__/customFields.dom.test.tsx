import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useRuntimeActions } from '../../../../../api/RuntimeProvider';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { expectAbsent } from '../../../../../test/expectAbsent';
import { renderServerItems } from './harness';
import { createMockServer, DONE_ID, OWNER_ID, TASK_ID } from './mockServer';

afterEach(() => {
  resetAllStores();
});

function calls(server: ReturnType<typeof createMockServer>, method: string, pathname: string) {
  return server.requests.filter((req) => req.method === method && req.pathname === pathname);
}

function alertText(scope: HTMLElement): string {
  return within(scope)
    .queryAllByRole('alert')
    .map((node) => node.textContent ?? '')
    .join(' ');
}

function addCustomField(
  dialog: HTMLElement,
  name: string,
  kind: 'text' | 'number' | 'date',
  value: string,
) {
  fireEvent.click(within(dialog).getByRole('button', { name: 'Add field' }));
  const names = within(dialog).getAllByLabelText('Field name');
  const types = within(dialog).getAllByLabelText('Field type');
  const values = within(dialog).getAllByLabelText('Field value');
  const index = names.length - 1;
  fireEvent.change(names[index]!, { target: { value: name } });
  fireEvent.change(types[index]!, { target: { value: kind } });
  fireEvent.change(values[index]!, { target: { value } });
}

describe('API-mode Work custom fields and estimate', () => {
  it('creates work with typed custom fields, Bug prompts, zero values and calendar dates', async () => {
    const server = createMockServer();
    renderServerItems(server);
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Checkout bug' } });
    fireEvent.change(within(dialog).getByLabelText('Type'), { target: { value: 'bug' } });
    fireEvent.change(within(dialog).getByLabelText('Environment'), {
      target: { value: 'Web · Production' },
    });
    fireEvent.change(within(dialog).getByLabelText('Severity'), { target: { value: 'Major' } });
    addCustomField(dialog, 'Customer', 'text', 'Northstar');
    addCustomField(dialog, 'Seat count', 'number', '0');
    addCustomField(dialog, 'Renewal on', 'date', '2024-02-29');
    fireEvent.change(within(dialog).getByLabelText('Estimate'), { target: { value: '0' } });

    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(calls(server, 'POST', '/v1/work-items')).toHaveLength(1));
    const request = calls(server, 'POST', '/v1/work-items')[0]!;
    expect(request.headers['idempotency-key']).toBeTruthy();
    expect(request.body).toEqual({
      title: 'Checkout bug',
      typeKey: 'bug',
      projectId: null,
      parentId: null,
      teamId: null,
      assigneeId: OWNER_ID,
      priority: 'medium',
      startOn: null,
      dueOn: null,
      publishOn: null,
      description: '',
      acceptance: '',
      labels: [],
      checklist: [],
      productIds: [],
      featureIds: [],
      fieldValues: {
        environment: { kind: 'text', value: 'Web · Production' },
        severity: { kind: 'text', value: 'Major' },
        Customer: { kind: 'text', value: 'Northstar' },
        'Seat count': { kind: 'number', value: 0 },
        'Renewal on': { kind: 'date', value: '2024-02-29' },
        points: { kind: 'number', value: 0 },
      },
    });
  });

  it('shows type-specific prompts and creates Proposal fields', async () => {
    const server = createMockServer();
    renderServerItems(server);
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    expectAbsent(within(dialog).queryByLabelText('Environment'));
    fireEvent.change(within(dialog).getByLabelText('Type'), { target: { value: 'bug' } });
    expect(within(dialog).getByLabelText('Environment')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('Type'), { target: { value: 'content' } });
    expect(within(dialog).getByLabelText('Channel')).toBeTruthy();
    expectAbsent(within(dialog).queryByLabelText('Environment'));
    fireEvent.change(within(dialog).getByLabelText('Type'), { target: { value: 'proposal' } });
    expect(within(dialog).getByLabelText('Account')).toBeTruthy();
    expect(within(dialog).getByLabelText('Seats')).toBeTruthy();
    expectAbsent(within(dialog).queryByLabelText('Channel'));
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Acme proposal' } });
    fireEvent.change(within(dialog).getByLabelText('Account'), { target: { value: 'Acme' } });
    fireEvent.change(within(dialog).getByLabelText('Seats'), { target: { value: '12' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(calls(server, 'POST', '/v1/work-items')).toHaveLength(1));
    expect(calls(server, 'POST', '/v1/work-items')[0]!.body).toMatchObject({
      title: 'Acme proposal',
      typeKey: 'proposal',
      fieldValues: {
        account: { kind: 'text', value: 'Acme' },
        seats: { kind: 'number', value: 12 },
      },
    });
  });

  it('refuses invalid values, duplicate keys and negative estimates before posting', async () => {
    const server = createMockServer();
    renderServerItems(server);
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Invalid draft' } });
    addCustomField(dialog, 'Score', 'number', '1e');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(alertText(dialog)).toContain('Enter a valid number for Score.'));
    expect(calls(server, 'POST', '/v1/work-items')).toHaveLength(0);

    const valueInputs = within(dialog).getAllByLabelText('Field value');
    fireEvent.change(valueInputs[0]!, { target: { value: '0' } });
    addCustomField(dialog, 'Score', 'number', '2');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(alertText(dialog)).toContain('Duplicate field name: Score.'));
    expect(calls(server, 'POST', '/v1/work-items')).toHaveLength(0);

    fireEvent.click(within(dialog).getAllByRole('button', { name: 'Remove Score' })[1]!);
    fireEvent.change(within(dialog).getByLabelText('Estimate'), { target: { value: '-1' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(alertText(dialog)).toContain('Enter an estimate of 0 or more.'));
    expect(calls(server, 'POST', '/v1/work-items')).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText('Estimate'), { target: { value: '0' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(calls(server, 'POST', '/v1/work-items')).toHaveLength(1));
    expect(calls(server, 'POST', '/v1/work-items')[0]!.body).toMatchObject({
      fieldValues: {
        Score: { kind: 'number', value: 0 },
        points: { kind: 'number', value: 0 },
      },
    });
  });

  it('edits typed and legacy fields in the inspector while preserving unrelated server fields', async () => {
    const server = createMockServer();
    const legacyChoice = { kind: 'choice', value: 'Major', options: [{ value: 'Major', label: 'Major' }] };
    const metadata = { nested: [1, { ok: true }], note: 'keep' };
    server.state.details.get(TASK_ID)!.fieldValues = {
      Customer: 'Northstar',
      Budget: { kind: 'number', value: 0 },
      LegacyChoice: legacyChoice,
      Metadata: metadata,
      Old: 'remove me',
      points: 0,
    };
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    await within(aside).findByLabelText('Title');
    expect((within(aside).getByLabelText('Customer') as HTMLInputElement).value).toBe('Northstar');
    expect((within(aside).getByLabelText('Budget') as HTMLInputElement).value).toBe('0');
    expect((within(aside).getByLabelText('Estimate') as HTMLInputElement).value).toBe('0');

    fireEvent.change(within(aside).getByLabelText('Customer'), {
      target: { value: 'Northstar Labs' },
    });
    fireEvent.change(within(aside).getByLabelText('Estimate'), { target: { value: '5' } });
    fireEvent.click(within(aside).getByRole('button', { name: 'Remove Old' }));
    addCustomField(aside, 'Seat count', 'number', '0');
    fireEvent.click(within(aside).getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(calls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)).toHaveLength(1));
    const expectedFieldValues = {
      Customer: { kind: 'text', value: 'Northstar Labs' },
      Budget: { kind: 'number', value: 0 },
      LegacyChoice: legacyChoice,
      Metadata: metadata,
      points: { kind: 'number', value: 5 },
      'Seat count': { kind: 'number', value: 0 },
    };
    expect(calls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)[0]!.body).toEqual({
      expectedVersion: 1,
      changes: { fieldValues: expectedFieldValues },
    });
    expect(await within(aside).findByText('Changes saved.')).toBeTruthy();
    expect(server.state.details.get(TASK_ID)?.fieldValues).toEqual(expectedFieldValues);
    expect(server.state.details.get(TASK_ID)?.version).toBe(2);
  });

  it('keeps a custom-field draft across conflict and refusal without marking success', async () => {
    const server = createMockServer();
    server.state.details.get(TASK_ID)!.fieldValues = { Customer: 'Northstar' };
    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    await within(aside).findByLabelText('Title');
    const customer = within(aside).getByLabelText('Customer');
    fireEvent.change(customer, { target: { value: 'Conflict draft' } });
    server.setIntercept((req) =>
      req.method === 'PATCH' && req.pathname === `/v1/work-items/${TASK_ID}`
        ? server.apiError(409, 'conflict', 'The request conflicts with the current state.')
        : null,
    );
    fireEvent.click(within(aside).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(calls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)).toHaveLength(1));
    expect(alertText(aside)).toContain('Latest values were loaded');
    expect((within(aside).getByLabelText('Customer') as HTMLInputElement).value).toBe('Conflict draft');
    expect(server.state.details.get(TASK_ID)?.fieldValues).toEqual({ Customer: 'Northstar' });

    server.setIntercept(null);
    fireEvent.click(within(aside).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(calls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)).toHaveLength(2));
    expect(calls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)[1]!.body).toEqual({
      expectedVersion: 1,
      changes: { fieldValues: { Customer: { kind: 'text', value: 'Conflict draft' } } },
    });
    expect(await within(aside).findByText('Changes saved.')).toBeTruthy();

    server.setIntercept((req) =>
      req.method === 'PATCH' && req.pathname === `/v1/work-items/${TASK_ID}`
        ? server.apiError(403, 'permission_denied', 'Permission denied.')
        : null,
    );
    fireEvent.change(within(aside).getByLabelText('Customer'), { target: { value: 'Refused draft' } });
    fireEvent.click(within(aside).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(calls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)).toHaveLength(3));
    expect(alertText(aside)).toContain('Permission denied.');
    expect((within(aside).getByLabelText('Customer') as HTMLInputElement).value).toBe('Refused draft');
    expectAbsent(within(aside).queryByText('Changes saved.'));
  });

  it('disables custom controls for archived and non-editable items', async () => {
    const server = createMockServer();
    server.state.details.get(TASK_ID)!.isArchived = true;
    server.state.details.get(TASK_ID)!.fieldValues = { Customer: 'Northstar' };
    const view = renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    await within(aside).findByLabelText('Title');
    expect((within(aside).getByLabelText('Customer') as HTMLInputElement).disabled).toBe(true);
    expect((within(aside).getByLabelText('Estimate') as HTMLInputElement).disabled).toBe(true);
    expectAbsent(within(aside).queryByRole('button', { name: 'Add field' }));
    expectAbsent(within(aside).queryByRole('button', { name: 'Remove Customer' }));
    view.unmount();
    resetAllStores();

    const guestServer = createMockServer({ role: 'guest' });
    renderServerItems(guestServer, { props: { itemId: TASK_ID } });
    const guestAside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    await within(guestAside).findByLabelText('Title');
    expect((within(guestAside).getByLabelText('Estimate') as HTMLInputElement).disabled).toBe(true);
    expectAbsent(within(guestAside).queryByRole('button', { name: 'Add field' }));
  });

  it('resets stale custom drafts across item and actor switches', async () => {
    const server = createMockServer();
    server.state.details.get(TASK_ID)!.fieldValues = { Customer: 'Task value' };
    server.state.details.get(DONE_ID)!.fieldValues = { Customer: 'Done value' };
    const view = renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    await within(aside).findByLabelText('Title');
    fireEvent.change(within(aside).getByLabelText('Customer'), { target: { value: 'Stale draft' } });

    fireEvent.click(screen.getByRole('button', { name: 'Ship brief' }));
    const doneAside = await screen.findByRole('complementary', { name: 'WRK-3 details' });
    await within(doneAside).findByLabelText('Title');
    expect((within(doneAside).getByLabelText('Customer') as HTMLInputElement).value).toBe('Done value');
    expectAbsent(screen.queryByDisplayValue('Stale draft'));
    fireEvent.click(screen.getByRole('button', { name: 'Review onboarding copy' }));
    const taskAside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    await within(taskAside).findByLabelText('Title');
    expect((within(taskAside).getByLabelText('Customer') as HTMLInputElement).value).toBe('Task value');
    expect(calls(server, 'PATCH', `/v1/work-items/${TASK_ID}`)).toHaveLength(0);
    expect(calls(server, 'PATCH', `/v1/work-items/${DONE_ID}`)).toHaveLength(0);
    view.unmount();
    resetAllStores();

    const actorServer = createMockServer();
    actorServer.state.details.get(TASK_ID)!.fieldValues = { Customer: 'Task value' };
    let bump: (() => void) | null = null;
    function ScopeProbe() {
      const actions = useRuntimeActions();
      bump = () => actions.setActingUser('another-actor');
      return null;
    }
    let detailCalls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    actorServer.setIntercept(async (req) => {
      if (req.method === 'GET' && req.pathname === `/v1/work-items/${TASK_ID}`) {
        detailCalls += 1;
        if (detailCalls === 2) await gate;
      }
      return null;
    });
    renderServerItems(actorServer, {
      props: { itemId: TASK_ID },
      extra: <ScopeProbe />,
    });
    const actorAside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    await within(actorAside).findByLabelText('Title');
    fireEvent.change(within(actorAside).getByLabelText('Customer'), { target: { value: 'Actor draft' } });
    act(() => bump!());
    expect(await screen.findByRole('status', { name: 'Loading work details' })).toBeTruthy();
    expectAbsent(screen.queryByDisplayValue('Actor draft'));
    await act(async () => {
      release();
    });
    expect(await screen.findByDisplayValue('Task value')).toBeTruthy();
    expectAbsent(screen.queryByDisplayValue('Actor draft'));
  });
});
