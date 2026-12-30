import { afterEach, expect, it, setSystemTime } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { envelope, scriptedRuntime } from '../../../../../auth/__tests__/fakeServer';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { CURRENT_USER, directoryPage, makeProject, mountDelivery, page } from './harness';

afterEach(() => {
  setSystemTime();
  resetAllStores();
});

it('saves an open risk form with the version it opened on, then with the reviewed one', async () => {
  let risk = {
    id: 'r1', projectId: 'p', title: 'Vendor delay', ownerId: CURRENT_USER, severity: 'high',
    mitigation: '', targetOn: null, status: 'open', resolutionNote: '', resolvedBy: null, resolvedAt: null,
    version: 1, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  };
  const { runtime, calls } = scriptedRuntime({
    'GET /v1/contacts/directory?limit=200': directoryPage(),
    'GET /v1/projects/p/finance-access': () => page([]),
    'GET /v1/projects/p/milestones': () => page([]),
    'GET /v1/projects/p/target-changes': () => page([]),
    'GET /v1/projects/p/risks': () => page([risk]),
    'PATCH /v1/projects/p/risks/r1': body => {
      const input = body as { expectedVersion: number };
      if (input.expectedVersion !== risk.version) return envelope(409, 'conflict');
      risk = { ...risk, ...input, version: risk.version + 1 };
      return Response.json(risk);
    },
  }, { migrated: ['tasks', 'contacts'] });
  mountDelivery(makeProject(), 'controls', runtime);

  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  const form = screen.getByRole('form', { name: 'Edit risk' });
  fireEvent.change(within(form).getByLabelText('Risk'), { target: { value: 'Vendor slipped' } });

  risk = { ...risk, mitigation: 'Added by a colleague', version: 2 };
  setSystemTime(Date.now() + 6_000);
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(calls.filter(call => call.key === 'GET /v1/projects/p/risks')).toHaveLength(2);

  const patches = () => calls.filter(call => call.key === 'PATCH /v1/projects/p/risks/r1');
  const save = () => fireEvent.click(within(form).getByRole('button', { name: 'Save changes' }));
  save();
  await waitFor(() => expect(patches()).toHaveLength(1));
  expect(patches()[0]!.body).toMatchObject({ expectedVersion: 1 });
  await waitFor(() => expect(within(form).getByRole('button', { name: 'Save changes' }).hasAttribute('disabled')).toBe(false));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  save();
  await waitFor(() => expect(patches()).toHaveLength(2));
  expect(patches()[1]!.body).toMatchObject({ expectedVersion: 2, title: 'Vendor slipped' });
});
