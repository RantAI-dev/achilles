import { describe, expect, test } from 'bun:test';
import type { CalcChange, StoredCell } from '../types';
import { book, sheet, StandInEngine } from './support/engine';
import { FRAME, harness, LOAD_CAP, TIME_CAP } from './support/harness';
import { seeded } from './support/random';

const SHEETS = ['s1', 's2'];
const KEYS = ['r1:c1', 'r2:c1', 'r3:c1', 'r1:c2', 'r2:c2', 'r3:c2'];

async function session(seed: number) {
  const random = seeded(seed);
  const faults: string[] = [];
  const world = harness({
    sheets: SHEETS.map((id) => [id, sheet([['r1:c1', 1], ['r2:c1', '=sum']])]),
    book: book(SHEETS),
    pieceSize: 1 + random.below(4),
    prepare: (worker, index) => {
      // Some new workers never answer.
      worker.hangs = index > 0 && random.next() < 0.1;
      let calculating = 0;
      const post = worker.port.post;
      worker.port.post = (message) => {
        if (calculating > 0) faults.push(`worker ${index} got a second calculation`);
        calculating += 1;
        post(message);
      };
      const listen = worker.port.onMessage;
      worker.port.onMessage = (run) =>
        listen((message) => {
          if (message.kind === 'values' && message.done) calculating -= 1;
          run(message);
        });
    },
  });
  const { client, clock, set, change } = world;

  const cell = (): StoredCell | null => {
    const kind = random.below(12);
    if (kind < 4) return random.below(100);
    if (kind === 4) return random.pick(['a', "'12", '']);
    if (kind === 5) return random.below(2) === 0;
    if (kind === 6) return '=sum';
    if (kind === 7) return `=ref:${random.pick(KEYS)}`;
    if (kind === 8) return '=text';
    if (kind === 9 && random.next() < 0.5) return '=boom';
    return null;
  };
  const anyChange = (): CalcChange => {
    const id = random.pick(SHEETS);
    const kind = random.below(10);
    if (kind === 0) return { kind: 'book', value: book(random.pick([SHEETS, ['s1'], ['s2', 's1']])) };
    if (kind === 1) {
      const { cells: _cells, cellStyles: _styles, ...structure } = sheet([], { deletedRows: random.pick([[], ['r2'], ['r3']]) });
      return { kind: 'sheet', sheet: id, value: structure };
    }
    if (kind === 2) return { kind: 'cellStyles', sheet: id, set: [[random.pick(KEYS), random.pick(['bold', null])]] };
    return { kind: 'cells', sheet: id, set: Array.from({ length: 1 + random.below(3) }, () => [random.pick(KEYS), cell()]) };
  };

  client.load();
  for (let turn = 0; turn < 300; turn += 1) {
    const roll = random.next();
    if (roll < 0.35) change(anyChange());
    else if (roll < 0.5) clock.advance(FRAME);
    else if (roll < 0.93) await world.last().step();
    else if (roll < 0.945) world.last().crash();
    else if (roll < 0.955) world.last().hangs = true;
    else if (roll < 0.97) clock.advance(random.pick([TIME_CAP, LOAD_CAP]));
    else if (roll < 0.98) random.pick(world.workers).late();
    else if (roll < 0.985) client.retry();
    else if (roll < 0.99) client.load();
    else await world.run();
  }

  // Half the sessions come to rest with a formula that stops the engine, the others without one.
  const stops = seed % 2 === 0;
  for (const id of SHEETS) {
    const stopping = world.document.snapshot().sheets.find(([name]) => name === id)?.[1].cells.filter(([, held]) => held === '=boom') ?? [];
    change({ kind: 'cells', sheet: id, set: stopping.map(([key]) => [key, null]) });
  }
  if (stops) {
    const { cells: _cells, cellStyles: _styles, ...structure } = sheet();
    change({ kind: 'book', value: book(SHEETS) }, { kind: 'sheet', sheet: 's1', value: structure });
    set(['r1:c1', '=boom']);
  }
  set(['r3:c2', 5]);
  // Every hung worker runs into its cap.
  const rest = async () => {
    for (let turn = 0; turn < 20; turn += 1) {
      await world.run();
      if (client.getSnapshot().status === 'ready') break;
      if (client.getSnapshot().status === 'failed') client.retry();
      clock.advance(LOAD_CAP);
    }
  };
  await rest();
  return { world, faults, stops, rest };
}

function expectFreshValues(world: Awaited<ReturnType<typeof session>>['world'], keys: string[]) {
  const fresh = new StandInEngine();
  const { book: finalBook, sheets } = world.document.snapshot();
  fresh.load(finalBook, sheets);
  // With care is what a fresh engine can do when a formula stops it, and the same otherwise.
  const expected = fresh.calculate(true);
  expect(world.client.getSnapshot().status).toBe('ready');
  for (const id of SHEETS) {
    for (const key of keys) {
      expect({ id, key, value: world.client.valueOf(id, key), stale: world.client.isStale(id, key) }).toEqual({
        id, key, value: expected.get(id)?.get(key) ?? null, stale: false,
      });
    }
  }
}

describe('random changes, failures and slow answers', () => {
  test.each(Array.from({ length: 60 }, (_, index) => index + 1))('seed %i ends with the values of a fresh engine', async (seed) => {
    const { world, faults, stops, rest } = await session(seed);
    expect(faults).toEqual([]);
    expect(world.workers.every((worker) => worker.postedAfterTerminate === 0)).toBe(true);
    expect(world.workers.slice(0, -1).every((worker) => worker.terminated)).toBe(true);
    expectFreshValues(world, KEYS);

    // A number costs no new worker, also while a formula stops the engine.
    world.last().hangs = false;
    const workers = world.workers.length;
    world.set(['r4:c1', 7]);
    await rest();
    expect(world.workers).toHaveLength(workers);
    // Without such a formula, the care may or may not have ended: only a formula change ends it.
    expect(world.last().received.at(-1)).toMatchObject(stops ? { kind: 'changes', careful: true } : { kind: 'changes' });
    expectFreshValues(world, [...KEYS, 'r4:c1']);

    if (!stops) return;
    // The row of the formula that stops the engine goes: the next calculation is in full again.
    world.last().hangs = false;
    const { cells: _cells, cellStyles: _styles, ...structure } = sheet([], { deletedRows: ['r1'] });
    world.change({ kind: 'sheet', sheet: 's1', value: structure });
    await rest();
    expect(world.workers).toHaveLength(workers);
    expect(world.last().received.at(-1)).toMatchObject({ kind: 'changes', careful: false });
    expect(world.client.valueOf('s1', 'r1:c1')).toBeNull();
    expectFreshValues(world, [...KEYS, 'r4:c1']);
    world.set(['r4:c1', 8]);
    await rest();
    expect(world.last().received.at(-1)).toMatchObject({ kind: 'changes', careful: false });
    expect(world.workers).toHaveLength(workers);
  });
});
