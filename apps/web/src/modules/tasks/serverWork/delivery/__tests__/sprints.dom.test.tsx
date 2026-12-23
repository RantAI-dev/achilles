import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, describe, expect, it } from 'bun:test';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { scriptedRuntime, envelope } from '../../../../../auth/__tests__/fakeServer';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { makeProject, mountDelivery, page } from './harness';
import { todayIsoLocal } from '../../items/labels';

afterEach(() => resetAllStores());

const workItems = [
  { id: 'i1', key: 'PRJ-1', title: 'Build login', typeKey: 'task', category: 'todo', priority: 'high' },
  { id: 'i2', key: 'PRJ-2', title: 'Ship docs', typeKey: 'task', category: 'done', priority: 'medium' },
];

interface SprintRow {
  id: string;
  projectId: string;
  name: string;
  goal: string;
  status: string;
  startsOn: string;
  endsOn: string;
  startedAt: string | null;
  finishedAt: string | null;
  itemIds: string[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

function makeSprint(id: string, overrides: Partial<SprintRow> = {}): SprintRow {
  return {
    id,
    projectId: 'p',
    name: 'Sprint 1',
    goal: 'Ship auth',
    status: 'planned',
    startsOn: '2026-12-01',
    endsOn: '2026-12-14',
    startedAt: null,
    finishedAt: null,
    itemIds: ['i1'],
    version: 2,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeRoutes() {
  let sprints: SprintRow[] = [
    makeSprint('sp1'),
    makeSprint('sp2', {
      name: 'Sprint 2', goal: 'Polish', startsOn: '2026-12-15', endsOn: '2026-12-28',
      itemIds: [], version: 1,
    }),
  ];
  const snapshots: Record<string, {
    start: Record<string, unknown>[];
    finish: Record<string, unknown>[];
  }> = {
    sp1: { start: [], finish: [] },
    sp2: { start: [], finish: [] },
  };
  const categoryById = new Map(workItems.map(item => [item.id, item]));
  const detailFor = (id: string) => {
    const sprint = sprints.find(row => row.id === id)!;
    const snaps = snapshots[id] ?? { start: [], finish: [] };
    return {
      sprint,
      startSnapshots: snaps.start,
      finishSnapshots: snaps.finish,
      carriedItemIds: snaps.finish.filter(snap => !snap.completedAt).map(snap => snap.itemId),
      completedItemIds: snaps.finish.filter(snap => snap.completedAt).map(snap => snap.itemId),
    };
  };
  const routes = {
    'GET /v1/projects/p/sprints': () => page(sprints),
    'POST /v1/projects/p/sprints': body => {
      const input = body as Record<string, unknown>;
      const row = makeSprint('sp3', {
        name: String(input.name), goal: String(input.goal ?? ''),
        startsOn: String(input.startsOn), endsOn: String(input.endsOn),
        itemIds: [...((input.itemIds as string[] | undefined) ?? [])], version: 1,
      });
      sprints = [...sprints, row];
      snapshots.sp3 = { start: [], finish: [] };
      return Response.json(row, { status: 201 });
    },
    'GET /v1/sprints/sp1': () => Response.json(detailFor('sp1')),
    'GET /v1/sprints/sp2': () => Response.json(detailFor('sp2')),
    'GET /v1/sprints/sp3': () => Response.json(detailFor('sp3')),
    'GET /v1/work-items?projectId=p': () => page(workItems),
    'PUT /v1/sprints/sp1/items': body => {
      const input = body as { expectedVersion: number; itemIds: string[] };
      const sprint = sprints.find(row => row.id === 'sp1')!;
      if (input.expectedVersion !== sprint.version) return envelope(409, 'conflict');
      sprints = sprints.map(row => row.id === 'sp1'
        ? { ...row, itemIds: [...input.itemIds], version: row.version + 1, updatedAt: '2026-12-02T00:00:00.000Z' }
        : row);
      return Response.json(detailFor('sp1'));
    },
    'POST /v1/sprints/sp1/start': body => {
      const input = body as { expectedVersion: number };
      const sprint = sprints.find(row => row.id === 'sp1')!;
      if (input.expectedVersion !== sprint.version) return envelope(409, 'conflict');
      sprints = sprints.map(row => row.id === 'sp1'
        ? { ...row, status: 'active', startedAt: '2026-12-02T00:00:00.000Z', version: row.version + 1 }
        : row);
      snapshots.sp1.start = sprint.itemIds.map(id => ({
        itemId: id, itemKey: categoryById.get(id)?.key ?? id,
        itemCategory: categoryById.get(id)?.category ?? 'todo',
        carriedToSprintId: null, completedAt: null,
      }));
      return Response.json(detailFor('sp1'));
    },
    'POST /v1/sprints/sp1/finish': body => {
      const input = body as { expectedVersion: number; nextSprintId: string | null };
      const sprint = sprints.find(row => row.id === 'sp1')!;
      if (input.expectedVersion !== sprint.version) return envelope(409, 'conflict');
      const finishedAt = '2026-12-15T00:00:00.000Z';
      const finishSnapshots = sprint.itemIds.map(id => {
        const item = categoryById.get(id)!;
        const done = item.category === 'done' || item.category === 'declined';
        return {
          itemId: id, itemKey: item.key, itemCategory: item.category,
          carriedToSprintId: done ? null : input.nextSprintId,
          completedAt: done ? finishedAt : null,
        };
      });
      snapshots.sp1.finish = finishSnapshots;
      sprints = sprints.map(row => row.id === 'sp1'
        ? { ...row, status: 'finished', finishedAt, version: row.version + 1 }
        : row);
      const carry = finishSnapshots.filter(snap => !snap.completedAt).map(snap => snap.itemId);
      if (input.nextSprintId) {
        sprints = sprints.map(row => row.id === input.nextSprintId
          ? { ...row, itemIds: [...row.itemIds, ...carry], version: row.version + 1 }
          : row);
      }
      return Response.json(detailFor('sp1'));
    },
  } as Record<string, (body: unknown) => Response | Promise<Response>>;
  return { routes, getSprints: () => sprints };
}

describe('ServerDelivery sprints', () => {
  it('creates a sprint with project work membership', async () => {
    const { routes } = makeRoutes();
    const { runtime, calls } = scriptedRuntime(routes, { migrated: ['tasks', 'contacts'] });
    mountDelivery(makeProject(), 'sprints', runtime);

    expect(await screen.findByText('Sprint 1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'New sprint' }));
    const form = screen.getByRole('form', { name: 'New sprint' });
    expect((within(form).getByLabelText('Starts on') as HTMLInputElement).value).toBe(todayIsoLocal());
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Sprint 3' } });
    fireEvent.change(within(form).getByLabelText('Goal'), { target: { value: 'Launch' } });
    fireEvent.change(within(form).getByLabelText('Starts on'), { target: { value: '2027-01-01' } });
    fireEvent.change(within(form).getByLabelText('Ends on'), { target: { value: '2027-01-14' } });
    fireEvent.click(await within(form).findByRole('checkbox', { name: /Build login/ }));
    fireEvent.click(within(form).getByRole('button', { name: 'Create sprint' }));

    await waitFor(() => expect(calls.some(call => call.key === 'POST /v1/projects/p/sprints')).toBe(true));
    expect(calls.find(call => call.key === 'POST /v1/projects/p/sprints')?.body).toEqual({
      name: 'Sprint 3', goal: 'Launch', startsOn: '2027-01-01', endsOn: '2027-01-14', itemIds: ['i1'],
    });
    expect(await screen.findByText('Sprint 3')).toBeTruthy();
  });

  it('edits membership, starts, finishes with carry-over to planned sprint and renders actual snapshots', async () => {
    const { routes } = makeRoutes();
    const { runtime, calls } = scriptedRuntime(routes, { migrated: ['tasks', 'contacts'] });
    mountDelivery(makeProject(), 'sprints', runtime);

    expect(await screen.findByRole('button', { name: 'Start sprint' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Edit items' }));
    const editForm = screen.getByRole('form', { name: 'Edit sprint items' });
    fireEvent.click(await within(editForm).findByRole('checkbox', { name: 'PRJ-2 Ship docs Done' }));
    fireEvent.click(within(editForm).getByRole('button', { name: 'Save items' }));
    await waitFor(() => expect(calls.some(call => call.key === 'PUT /v1/sprints/sp1/items')).toBe(true));
    expect(calls.find(call => call.key === 'PUT /v1/sprints/sp1/items')?.body).toEqual({
      expectedVersion: 2, itemIds: ['i1', 'i2'],
    });
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Edit sprint items' }) === null).toBe(true));

    fireEvent.click(await screen.findByRole('button', { name: 'Start sprint' }));
    await waitFor(() => expect(calls.some(call => call.key === 'POST /v1/sprints/sp1/start')).toBe(true));
    expect(calls.find(call => call.key === 'POST /v1/sprints/sp1/start')?.body).toEqual({ expectedVersion: 3 });
    expect(await screen.findByText('PRJ-1 Build login')).toBeTruthy();
    expect(screen.getByText('PRJ-2 Ship docs')).toBeTruthy();

    fireEvent.click(await screen.findByRole('button', { name: 'Finish sprint' }));
    const finishForm = screen.getByRole('form', { name: 'Finish sprint' });
    fireEvent.change(within(finishForm).getByLabelText('Carry unfinished items to'), { target: { value: 'sp2' } });
    fireEvent.click(within(finishForm).getByRole('button', { name: 'Finish sprint' }));
    await waitFor(() => expect(calls.some(call => call.key === 'POST /v1/sprints/sp1/finish')).toBe(true));
    expect(calls.find(call => call.key === 'POST /v1/sprints/sp1/finish')?.body).toEqual({
      expectedVersion: 4, nextSprintId: 'sp2',
    });
    expect(await screen.findByText('Carried to Sprint 2')).toBeTruthy();
    expect(await screen.findByText('Completed Dec 15')).toBeTruthy();
    expect(screen.getByText('1 completed · 1 carried')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Start sprint' }));
    expectAbsent(screen.queryByRole('button', { name: 'Finish sprint' }));
  });

  it('refreshes on stale sprint versions', async () => {
    const { routes } = makeRoutes();
    const staleRuntime = scriptedRuntime({
      ...routes,
      'POST /v1/sprints/sp1/start': () => envelope(409, 'conflict', { message: 'Sprint changed.' }),
    }, { migrated: ['tasks', 'contacts'] });
    mountDelivery(makeProject(), 'sprints', staleRuntime.runtime);
    expect(await screen.findByRole('button', { name: 'Start sprint' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Start sprint' }));
    expect(await screen.findByText('Sprint changed.')).toBeTruthy();
    await waitFor(() => expect(
      staleRuntime.calls.filter(call => call.key === 'GET /v1/projects/p/sprints').length,
    ).toBeGreaterThan(1));
  });

  it('keeps accepted projects read-only', async () => {
    const { routes } = makeRoutes();
    const readOnlyRuntime = scriptedRuntime(routes, { migrated: ['tasks', 'contacts'] });
    mountDelivery(makeProject({ state: 'closed' }), 'sprints', readOnlyRuntime.runtime);
    expect(await screen.findByText('Sprint 1')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'New sprint' }));
    expectAbsent(screen.queryByRole('button', { name: 'Start sprint' }));
    expectAbsent(screen.queryByRole('button', { name: 'Edit items' }));
    expect(screen.getByText(/Accepted projects keep sprints read-only until reopened/)).toBeTruthy();
    expect(readOnlyRuntime.calls.filter(call => !call.key.startsWith('GET '))).toEqual([]);
  });
});
