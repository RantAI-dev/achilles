import { describe, expect, test } from 'bun:test';
import { createCalcClient } from '../calcClient';
import type { CalcValue, StoredCell } from '../types';
import { book, sheet } from './support/engine';
import { FakeClock, FRAME, harness, LOAD_CAP, TIME_CAP, type HarnessOptions } from './support/harness';

const value = (v: CalcValue['value'], text = String(v).toUpperCase()): CalcValue => ({ value: v, text });

async function opened(cells: [string, StoredCell][], options: HarnessOptions = {}) {
  const world = harness({ sheets: [['s1', sheet(cells)]], ...options });
  world.client.load();
  await world.run();
  const read = (key: string) => world.client.valueOf('s1', key);
  const stale = (key: string) => world.client.isStale('s1', key);
  return { ...world, read, stale };
}

describe('loading', () => {
  test('posts the present state at once, and shows plain cells before the engine answers', async () => {
    const world = harness({ sheets: [['s1', sheet([['r1:c1', 0.1 + 0.2], ['r2:c1', "'12"], ['r3:c1', true], ['r4:c1', '=sum']])]] });
    expect(world.client.getSnapshot()).toEqual({ status: 'loading', version: 0 });
    world.client.load();
    expect(world.workers).toHaveLength(1);
    expect(world.last().received).toEqual([{ kind: 'load', ...world.document.snapshot(), version: 1, careful: false }]);
    expect(world.client.valueOf('s1', 'r1:c1')).toEqual({ value: 0.1 + 0.2, text: '0.3' });
    expect(world.client.valueOf('s1', 'r2:c1')).toEqual({ value: '12', text: '12' });
    expect(world.client.valueOf('s1', 'r3:c1')).toEqual({ value: true, text: 'TRUE' });
    expect(world.client.valueOf('s1', 'r4:c1')).toBeNull();
    for (const key of ['r1:c1', 'r4:c1']) expect(world.client.isStale('s1', key)).toBe(true);

    await world.run();
    expect(world.client.getSnapshot()).toEqual({ status: 'ready', version: 1 });
    expect(world.client.valueOf('s1', 'r1:c1')).toEqual(value(0.1 + 0.2));
    expect(world.client.valueOf('s1', 'r4:c1')).toEqual(value(0.1 + 0.2));
    expect(world.client.isStale('s1', 'r4:c1')).toBe(false);
  });

  test('writes a provisional number with the decimal sign of the workbook', async () => {
    const world = harness({ sheets: [['s1', sheet([['r1:c1', 1234.5]])]], book: book(['s1'], { locale: 'id-ID' }) });
    world.client.load();
    expect(world.client.valueOf('s1', 'r1:c1')?.text).toBe('1234,5');
    world.change({ kind: 'book', value: book(['s1'], { locale: 'en-US' }) });
    world.set(['r2:c1', 2.5]);
    expect(world.client.valueOf('s1', 'r2:c1')?.text).toBe('2.5');
  });

  test('load again replaces the worker with one that has the new state', async () => {
    const world = await opened([['r1:c1', 1], ['r2:c1', 2]]);
    world.document.load(book(), [['s1', sheet([['r1:c1', 5]])]]);
    world.client.load();
    expect(world.workers).toHaveLength(2);
    expect(world.workers[0].terminated).toBe(true);
    await world.run();
    expect(world.read('r1:c1')).toEqual(value(5));
    expect(world.read('r2:c1')).toBeNull();
  });
});

describe('load again, for subscribers', () => {
  test('names a cell that only had a provisional value and is gone', async () => {
    const world = await opened([]);
    world.set(['r1:c1', 1]);
    world.document.load(book(), []);
    const heard: string[] = [];
    world.client.subscribe((changed) => heard.push(...changed.flatMap((entry) => entry.keys)));
    world.client.load();
    expect(world.client.valueOf('s1', 'r1:c1')).toBeNull();
    expect(heard).toContain('r1:c1');
  });
});

describe('changes', () => {
  test('are posted after one frame, a burst of them as one calculation', async () => {
    const world = await opened([['r1:c1', 1]]);
    world.set(['r1:c1', 2]);
    world.set(['r2:c1', 3]);
    expect(world.last().received).toHaveLength(1);
    expect(world.client.getSnapshot()).toEqual({ status: 'calculating', version: 1 });
    world.clock.advance(FRAME);
    expect(world.last().received).toHaveLength(2);
    expect(world.last().received[1]).toMatchObject({ kind: 'changes', version: 3, careful: false });
    expect(world.last().received[1]).toHaveProperty('changes.length', 2);
    await world.run();
    expect(world.client.getSnapshot()).toEqual({ status: 'ready', version: 3 });
  });

  test('that arrive during a calculation wait and lead to one more', async () => {
    const world = await opened([['r1:c1', 1], ['r2:c1', '=sum']]);
    world.set(['r1:c1', 2]);
    world.clock.advance(FRAME);
    world.set(['r1:c1', 3]);
    world.clock.advance(FRAME);
    world.set(['r1:c1', 4]);
    world.clock.advance(FRAME);
    expect(world.last().received).toHaveLength(2);
    // The answer for the first change is older than the cell's, which stays stale.
    await world.last().step();
    await world.last().step();
    await world.last().step();
    expect(world.read('r2:c1')).toEqual(value(2));
    expect(world.read('r1:c1')).toEqual(value(4));
    expect(world.stale('r1:c1')).toBe(true);
    await world.run();
    expect(world.last().received).toHaveLength(3);
    expect(world.read('r2:c1')).toEqual(value(4));
    expect(world.stale('r1:c1')).toBe(false);
    expect(world.workers).toHaveLength(1);
  });

  test('show at once what can be shown, and what is old as stale', async () => {
    const world = await opened([['r1:c1', 1], ['r2:c1', '=sum'], ['r3:c1', 'x']]);
    world.set(['r2:c1', '=ref:r1:c1'], ['r4:c1', '=sum'], ['r3:c1', null], ['r5:c1', 'new']);
    expect(world.read('r2:c1')).toEqual(value(1));
    expect(world.read('r4:c1')).toBeNull();
    expect(world.read('r3:c1')).toBeNull();
    expect(world.read('r5:c1')).toEqual(value('new', 'new'));
    for (const key of ['r2:c1', 'r3:c1', 'r4:c1', 'r5:c1']) expect(world.stale(key)).toBe(true);
    expect(world.stale('r1:c1')).toBe(false);
    await world.run();
    expect(world.read('r2:c1')).toEqual(value(2));
    expect(world.read('r5:c1')).toEqual(value('new'));
    for (const key of ['r2:c1', 'r3:c1', 'r4:c1', 'r5:c1']) expect(world.stale(key)).toBe(false);
  });

  test('a plain cell that becomes a formula keeps what it showed', async () => {
    const world = await opened([]);
    world.set(['r1:c1', 7]);
    world.set(['r1:c1', '=sum']);
    expect(world.read('r1:c1')).toEqual(value(7));
    await world.run();
    expect(world.read('r1:c1')).toEqual(value(0));
  });

  test('of a style leave the value as it is, and the new text arrives', async () => {
    const world = await opened([['r1:c1', 2]]);
    world.change({ kind: 'cellStyles', sheet: 's1', set: [['r1:c1', 'bold']] });
    expect(world.read('r1:c1')).toEqual(value(2));
    expect(world.stale('r1:c1')).toBe(false);
    await world.run();
    expect(world.last().received.at(-1)).toMatchObject({ kind: 'changes', changes: [{ kind: 'cellStyles' }] });
    expect(world.read('r1:c1')).toEqual(value(2, '2|bold'));
  });

  test('of a style do not hold up a cell that was already stale', async () => {
    const world = await opened([['r1:c1', 2]]);
    world.set(['r1:c1', 3]);
    world.clock.advance(FRAME);
    world.change({ kind: 'cellStyles', sheet: 's1', set: [['r1:c1', 'bold']] });
    await world.last().step();
    await world.last().step();
    await world.last().step();
    expect(world.read('r1:c1')).toEqual(value(3));
    expect(world.stale('r1:c1')).toBe(false);
    await world.run();
    expect(world.read('r1:c1')).toEqual(value(3, '3|bold'));
  });

  test('before load, or none at all, start nothing', async () => {
    const world = harness();
    world.set(['r1:c1', 1]);
    world.client.change([]);
    await world.run();
    expect(world.workers).toHaveLength(0);
    expect(world.client.getSnapshot()).toEqual({ status: 'loading', version: 0 });
  });
});

describe('subscribers', () => {
  test('hear which cells changed, and the snapshot stays the same object until it changes', async () => {
    const world = await opened([['r1:c1', 1], ['r2:c1', '=sum']]);
    const heard: { sheet: string; keys: string[] }[][] = [];
    const leave = world.client.subscribe((changed) => heard.push(changed));
    const before = world.client.getSnapshot();
    expect(world.client.getSnapshot()).toBe(before);
    world.set(['r1:c1', 2]);
    expect(heard).toEqual([[{ sheet: 's1', keys: ['r1:c1'] }]]);
    expect(world.client.getSnapshot()).not.toBe(before);
    await world.run();
    expect(heard.at(-1)?.[0].keys.sort()).toEqual(['r1:c1', 'r2:c1']);
    leave();
    const count = heard.length;
    world.set(['r1:c1', 3]);
    await world.run();
    expect(heard).toHaveLength(count);
  });

  test('takes values that come in pieces', async () => {
    const cells = [1, 2, 3, 4, 5].map((n): [string, number] => [`r${n}:c1`, n]);
    const world = await opened(cells, { pieceSize: 2 });
    expect(cells.map(([key]) => world.read(key)?.value)).toEqual([1, 2, 3, 4, 5]);
    expect(world.client.getSnapshot().status).toBe('ready');
  });
});

describe('a subscriber', () => {
  const broken = () => {
    throw new Error('subscriber broke');
  };

  test('that throws stops neither the others nor the client, and its error is thrown again from a timer', async () => {
    const world = await opened([['r1:c1', 1]]);
    let heard = 0;
    world.client.subscribe(broken);
    world.client.subscribe(() => (heard += 1));
    world.set(['r1:c1', 2]);
    expect(heard).toBe(1);
    expect(() => world.clock.advance(0)).toThrow('subscriber broke');
  });

  test.each(['change', 'load', 'a worker message'])('that throws does not throw out of %s', async (from) => {
    const world = await opened([['r1:c1', 1]]);
    world.set(['r1:c1', 2]);
    world.clock.advance(FRAME);
    world.client.subscribe(broken);
    if (from === 'change') world.set(['r1:c1', 3]);
    else if (from === 'load') world.client.load();
    else world.last().toPage({ kind: 'values', version: 2, sheets: [['s1', [['r1:c1', value(2)]]]], done: true });
    expect(() => world.clock.advance(0)).toThrow('subscriber broke');
  });

  test('that takes another off keeps it from being called in the same round', async () => {
    const world = await opened([['r1:c1', 1]]);
    let heard = 0;
    let leave = () => {};
    world.client.subscribe(() => leave());
    leave = world.client.subscribe(() => (heard += 1));
    world.set(['r1:c1', 2]);
    expect(heard).toBe(0);
  });

  test('that destroys the client keeps the others from being called', async () => {
    const world = await opened([['r1:c1', 1]]);
    let heard = 0;
    world.client.subscribe(() => world.client.destroy());
    world.client.subscribe(() => (heard += 1));
    world.set(['r1:c1', 2]);
    expect(heard).toBe(0);
  });
});

describe('old answers', () => {
  test('of a version already shown are dropped', async () => {
    const world = await opened([['r1:c1', 1]]);
    world.set(['r1:c1', 2]);
    await world.run();
    world.set(['r1:c1', 3]);
    world.clock.advance(FRAME);
    world.last().toPage({ kind: 'values', version: 1, sheets: [['s1', [['r1:c1', value(99)]]]], done: true });
    expect(world.read('r1:c1')).toEqual(value(3));
    expect(world.client.getSnapshot().version).toBe(2);
  });

  test('of a terminated worker are dropped', async () => {
    const world = await opened([['r1:c1', 1]]);
    const old = world.last();
    world.client.load();
    old.toPage({ kind: 'values', version: 2, sheets: [['s1', [['r1:c1', value(99)]]]], done: true });
    old.crash();
    await world.run();
    expect(world.read('r1:c1')).toEqual(value(1));
    expect(world.workers).toHaveLength(2);
  });
});

describe('failures', () => {
  test('a worker error starts a new worker from the present state, once and careful', async () => {
    const world = await opened([['r1:c1', 1], ['r2:c1', '=sum']]);
    world.set(['r1:c1', 2]);
    world.set(['r3:c1', 3]);
    world.last().crash();
    expect(world.workers).toHaveLength(2);
    expect(world.workers[0].terminated).toBe(true);
    // The state already holds the changes: the new worker gets it and nothing else.
    await world.run();
    expect(world.last().received).toEqual([{ kind: 'load', ...world.document.snapshot(), version: 3, careful: true }]);
    expect(world.last().engine.calls.map((call) => call.kind)).toEqual(['load', 'calculate']);
    expect(world.read('r2:c1')).toEqual(value(5));
    expect(world.stale('r1:c1')).toBe(false);
    expect(world.client.getSnapshot()).toEqual({ status: 'ready', version: 3 });
  });

  test('changes made while the new worker calculates are sent to it, and only those', async () => {
    const world = await opened([['r1:c1', 1]]);
    world.set(['r1:c1', 2]);
    world.last().crash();
    world.set(['r2:c1', 3]);
    await world.run();
    expect(world.last().received.map((message) => message.kind)).toEqual(['load', 'changes']);
    expect(world.last().received[1]).toMatchObject({ careful: true, changes: [{ set: [['r2:c1', 3]] }] });
    expect(world.read('r2:c1')).toEqual(value(3));
  });

  test('an engine that throws is replaced by a careful one', async () => {
    const world = await opened([['r1:c1', '=boom']]);
    expect(world.workers).toHaveLength(2);
    expect(world.read('r1:c1')).toEqual(value({ error: '#CAREFUL' }, '#CAREFUL'));
    expect(world.client.getSnapshot().status).toBe('ready');
  });

  test('drops values of cells that a new worker no longer has', async () => {
    const world = await opened([['r1:c1', 1], ['r2:c1', 2]]);
    world.set(['r2:c1', null]);
    world.last().crash();
    await world.run();
    expect(world.read('r2:c1')).toBeNull();
    expect(world.read('r1:c1')).toEqual(value(1));
  });

  const broken: HarnessOptions = { prepare: (worker, index) => index > 0 && (worker.hangs = true) };

  async function failed() {
    const world = await opened([['r1:c1', 1], ['r2:c1', '=sum']], broken);
    world.set(['r1:c1', 2]);
    world.last().crash();
    world.clock.advance(LOAD_CAP);
    await world.run();
    return world;
  }

  test('twice in a row is failed: old values stay and everything is stale', async () => {
    const world = await failed();
    expect(world.client.getSnapshot()).toEqual({ status: 'failed', version: 1 });
    expect(world.workers).toHaveLength(2);
    expect(world.workers.every((worker) => worker.terminated)).toBe(true);
    expect(world.read('r2:c1')).toEqual(value(1));
    expect(world.read('r1:c1')).toEqual(value(2));
    for (const key of ['r1:c1', 'r2:c1']) expect(world.stale(key)).toBe(true);
    world.clock.advance(LOAD_CAP * 10);
    await world.run();
    expect(world.workers).toHaveLength(2);
  });

  test('each later change tries once more', async () => {
    const world = await failed();
    world.set(['r1:c1', 3]);
    await world.run();
    expect(world.workers).toHaveLength(3);
    expect(world.last().received[0]).toMatchObject({ kind: 'load', careful: true });
    expect(world.stale('r2:c1')).toBe(true);
    world.clock.advance(LOAD_CAP);
    await world.run();
    expect(world.workers).toHaveLength(3);
    expect(world.client.getSnapshot().status).toBe('failed');
  });

  test('a later change that calculates ends the failure', async () => {
    const world = await opened([['r1:c1', '=boom']], {
      prepare: (worker, index) => index === 1 && (worker.hangs = true),
    });
    world.clock.advance(LOAD_CAP);
    await world.run();
    expect(world.client.getSnapshot().status).toBe('failed');
    world.set(['r1:c1', 4]);
    await world.run();
    expect(world.client.getSnapshot().status).toBe('ready');
    expect(world.read('r1:c1')).toEqual(value(4));
    expect(world.stale('r1:c1')).toBe(false);
  });

  test('retry starts over, without care first', async () => {
    const world = await failed();
    world.client.retry();
    expect(world.workers).toHaveLength(3);
    expect(world.last().received[0]).toMatchObject({ kind: 'load', careful: false });
    expect(world.client.getSnapshot().status).toBe('calculating');
    world.clock.advance(LOAD_CAP);
    expect(world.workers).toHaveLength(4);
    expect(world.last().received[0]).toMatchObject({ kind: 'load', careful: true });
  });

  test('a calculation over the time cap', async () => {
    const world = await opened([['r1:c1', 1]]);
    world.set(['r1:c1', 2]);
    world.last().hangs = true;
    world.clock.advance(FRAME);
    world.clock.advance(TIME_CAP - 1);
    expect(world.workers).toHaveLength(1);
    world.clock.advance(1);
    expect(world.workers).toHaveLength(2);
    expect(world.workers[0].terminated).toBe(true);
    await world.run();
    expect(world.read('r1:c1')).toEqual(value(2));
  });

  test('gives the engine its own time to load, then the time cap to calculate', () => {
    const world = harness();
    world.client.load();
    world.clock.advance(LOAD_CAP - 1);
    expect(world.workers).toHaveLength(1);
    world.last().toPage({ kind: 'running', version: 1 });
    world.clock.advance(TIME_CAP - 1);
    expect(world.workers).toHaveLength(1);
    world.clock.advance(1);
    expect(world.workers).toHaveLength(2);
  });

  test('a worker that cannot start, or cannot be posted to, ends in failed', () => {
    for (const where of ['start', 'post', 'snapshot'] as const) {
      const clock = new FakeClock();
      let starts = 0;
      const boom = () => {
        throw new Error(where);
      };
      const client = createCalcClient({
        clock,
        snapshot: () => (where === 'snapshot' ? boom() : { book: book(), sheets: [] }),
        startWorker: () => {
          starts += 1;
          if (where === 'start') boom();
          return { post: where === 'post' ? boom : () => undefined, onMessage: () => undefined, onError: () => undefined, terminate: () => undefined };
        },
      });
      client.load();
      expect(client.getSnapshot().status).toBe('failed');
      expect(starts).toBe(2);
      client.change([{ kind: 'book', value: book() }]);
      clock.advance(FRAME);
      expect(client.getSnapshot().status).toBe('failed');
      expect(starts).toBe(3);
      expect(clock.pending).toBe(0);
    }
  });

  test('a worker that stops again and again while idle does not loop', async () => {
    const world = await opened([['r1:c1', 1]]);
    for (let turn = 0; turn < 5; turn += 1) {
      world.last().crash();
      await world.run();
    }
    expect(world.workers).toHaveLength(2);
    expect(world.client.getSnapshot().status).toBe('failed');
  });
});

describe('after a careful calculation succeeded', () => {
  type World = Awaited<ReturnType<typeof opened>>;
  /** The first worker stops at `=boom`, so the second one has calculated with care. */
  const careful = (cells: [string, StoredCell][] = [], options: HarnessOptions = {}) => opened([['r1:c1', '=boom'], ...cells], options);
  const nextCare = async (world: World, ...cells: [string, StoredCell | null][]) => {
    const before = world.last().received.length;
    const worker = world.last();
    world.set(...cells);
    await world.run();
    const sent = worker.received[before];
    return sent.kind === 'changes' && sent.careful;
  };

  test('later changes are calculated with care on the same worker', async () => {
    const world = await careful();
    expect(await nextCare(world, ['r2:c1', 1])).toBe(true);
    expect(await nextCare(world, ['r3:c1', 'a'], ['r2:c1', null])).toBe(true);
    world.change({ kind: 'cellStyles', sheet: 's1', set: [['r3:c1', 'bold']] });
    await world.run();
    expect(world.last().received.at(-1)).toMatchObject({ careful: true });
    expect(world.workers).toHaveLength(2);
    expect(world.read('r1:c1')).toEqual(value({ error: '#CAREFUL' }, '#CAREFUL'));
  });

  test('a formula that is set gets one normal try, with the usual recovery', async () => {
    const world = await careful();
    expect(await nextCare(world, ['r2:c1', '=sum'])).toBe(false);
    expect(world.workers).toHaveLength(3);
    expect(world.last().received[0]).toMatchObject({ kind: 'load', careful: true });
    expect(world.client.getSnapshot().status).toBe('ready');
    expect(await nextCare(world, ['r3:c1', 1])).toBe(true);
    expect(world.workers).toHaveLength(3);
  });

  test('so does an array formula', async () => {
    const world = await careful();
    expect(await nextCare(world, ['r2:c1', { f: '=sum', to: 'r3:c1' }])).toBe(false);
  });

  test.each<[string, StoredCell | null]>([['cleared', null], ['overwritten with a number', 5]])(
    'a formula that is %s gets one, and without it the care ends',
    async (_how, cell) => {
      const world = await careful();
      expect(await nextCare(world, ['r1:c1', cell])).toBe(false);
      expect(await nextCare(world, ['r2:c1', 1])).toBe(false);
      expect(world.workers).toHaveLength(2);
    },
  );

  test('a formula that was there when the worker was loaded counts, and one set later', async () => {
    const world = await careful([['r2:c1', '=sum']]);
    expect(await nextCare(world, ['r2:c1', 3])).toBe(false);
    expect(world.workers).toHaveLength(3);
    // The cell holds no formula any more.
    expect(await nextCare(world, ['r2:c1', 4])).toBe(true);
    await nextCare(world, ['r3:c1', '=sum']);
    expect(world.workers).toHaveLength(4);
    expect(await nextCare(world, ['r3:c1', null])).toBe(false);
  });

  test('a formula set while the careful worker calculates is tried after it', async () => {
    const world = await opened([['r1:c1', 1]]);
    world.document.apply([{ kind: 'cells', sheet: 's1', set: [['r1:c1', '=boom']] }]);
    world.last().crash();
    world.set(['r2:c1', '=sum']);
    await world.run();
    expect(world.workers[1].received.map((message) => message.kind === 'changes' && message.careful)).toEqual([false, false]);
  });

  test('retry and load calculate in full again', async () => {
    for (const again of ['retry', 'load'] as const) {
      const world = await careful();
      world.document.apply([{ kind: 'cells', sheet: 's1', set: [['r1:c1', 1]] }]);
      world.client[again]();
      expect(world.last().received[0]).toMatchObject({ kind: 'load', careful: false });
      await world.run();
      expect(await nextCare(world, ['r2:c1', 2])).toBe(false);
    }
  });

  test('also when that calculation was the try of a failed client', async () => {
    const world = await careful([], { prepare: (worker, index) => index === 1 && (worker.hangs = true) });
    world.clock.advance(LOAD_CAP);
    await world.run();
    expect(world.client.getSnapshot().status).toBe('failed');
    world.set(['r2:c1', 1]);
    await world.run();
    expect(world.client.getSnapshot().status).toBe('ready');
    expect(await nextCare(world, ['r2:c1', 2])).toBe(true);
  });
});

describe('destroy', () => {
  test('terminates the worker and calls nothing after it', async () => {
    const world = await opened([['r1:c1', 1]]);
    let heard = 0;
    world.client.subscribe(() => (heard += 1));
    world.set(['r1:c1', 2]);
    const count = heard;
    world.client.destroy();
    expect(world.last().terminated).toBe(true);
    expect(world.clock.pending).toBe(0);
    world.set(['r1:c1', 3]);
    world.client.load();
    world.client.retry();
    world.last().crash();
    world.last().toPage({ kind: 'failed', version: 2, message: 'late' });
    world.clock.advance(LOAD_CAP);
    expect(heard).toBe(count);
    expect(world.workers).toHaveLength(1);
    expect(world.last().postedAfterTerminate).toBe(0);
  });
});
