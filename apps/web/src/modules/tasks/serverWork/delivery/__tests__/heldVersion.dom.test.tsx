import { afterEach, expect, it, setSystemTime } from 'bun:test';
import { act, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react';
import { envelope, scriptedRuntime } from '../../../../../auth/__tests__/fakeServer';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { useVersionsAtOpen } from '../../heldVersion';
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

const later = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

it('saves a budget opened again right after a save with the saved version', async () => {
  const money = (amount: number) => ({ amount, currency: 'USD' });
  let budget = {
    projectId: 'p', budget: money(10000), spent: money(0), committed: money(0),
    remaining: money(10000), isOverrun: false, version: 1, updatedAt: '2026-12-01T00:00:00.000Z',
  };
  const { runtime, calls } = scriptedRuntime({
    'GET /v1/contacts/directory?limit=200': directoryPage(),
    'GET /v1/projects/p/finance-access': () => page([]),
    'GET /v1/projects/p/milestones': () => page([]),
    'GET /v1/projects/p/target-changes': () => page([]),
    'GET /v1/projects/p/risks': () => page([]),
    'GET /v1/projects/p/budget': async () => {
      if (budget.version > 1) await new Promise((resolve) => setTimeout(resolve, 80));
      return Response.json(budget);
    },
    'PUT /v1/projects/p/budget': body => {
      const input = body as { expectedVersion: number };
      if (input.expectedVersion !== budget.version) return envelope(409, 'conflict');
      budget = { ...budget, version: budget.version + 1 };
      return Response.json(budget);
    },
  }, { migrated: ['tasks', 'contacts'] });
  mountDelivery(makeProject(), 'controls', runtime);
  const puts = () => calls.filter(call => call.key === 'PUT /v1/projects/p/budget');

  async function editAndSave() {
    fireEvent.click(await screen.findByRole('button', { name: 'Edit budget' }));
    const form = screen.getByRole('form', { name: 'Edit budget' });
    const count = puts().length + 1;
    fireEvent.click(within(form).getByRole('button', { name: 'Save budget' }));
    await waitFor(() => expect(puts()).toHaveLength(count));
    expect(puts()[count - 1]!.body).toMatchObject({ expectedVersion: count });
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Edit budget' }) === null).toBe(true));
  }
  await editAndSave();
  await editAndSave();
});

it('saves a risk opened again right after a save with the saved version', async () => {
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
    'GET /v1/projects/p/risks': async () => {
      if (risk.version > 1) await new Promise((resolve) => setTimeout(resolve, 80));
      return page([risk]);
    },
    'PATCH /v1/projects/p/risks/r1': body => {
      const input = body as { expectedVersion: number };
      if (input.expectedVersion !== risk.version) return envelope(409, 'conflict');
      risk = { ...risk, ...input, version: risk.version + 1 };
      return Response.json(risk);
    },
  }, { migrated: ['tasks', 'contacts'] });
  mountDelivery(makeProject(), 'controls', runtime);
  const patches = () => calls.filter(call => call.key === 'PATCH /v1/projects/p/risks/r1');

  async function editAndSave() {
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const form = screen.getByRole('form', { name: 'Edit risk' });
    const count = patches().length + 1;
    fireEvent.click(within(form).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches()).toHaveLength(count));
    expect(patches()[count - 1]!.body).toMatchObject({ expectedVersion: count });
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Edit risk' }) === null).toBe(true));
  }
  await editAndSave();
  await editAndSave();
});

it('holds every row again at the refresh that follows a refusal', async () => {
  const rows = (a: number, b: number) => [{ id: 'a', version: a }, { id: 'b', version: b }];
  const hook = renderHook(({ list }) => useVersionsAtOpen(true, list), { initialProps: { list: rows(1, 1) } });
  const sent = () => hook.result.current.versionOf;

  let arrive!: () => void;
  act(() => { void hook.result.current.retake(new Promise<void>((resolve) => { arrive = resolve; })); });
  hook.rerender({ list: rows(1, 1) });
  expect(sent()(rows(1, 1)[0]!)).toBe(1);

  hook.rerender({ list: rows(2, 1) });
  arrive();
  await later();
  hook.rerender({ list: rows(2, 2) });
  expect(rows(2, 2).map(row => sent()(row))).toEqual([2, 1]);
});

it('holds the rows again after a refusal that changed no version', async () => {
  const rows = (version: number) => [{ id: 'a', version }];
  const hook = renderHook(({ list }) => useVersionsAtOpen(true, list), { initialProps: { list: rows(1) } });
  act(() => { void hook.result.current.retake(Promise.resolve()); });
  await later();
  hook.rerender({ list: rows(2) });
  expect(hook.result.current.versionOf(rows(2)[0]!)).toBe(1);
});
