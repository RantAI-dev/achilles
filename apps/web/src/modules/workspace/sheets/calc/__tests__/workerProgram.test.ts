import { describe, expect, test } from 'bun:test';
import type { FromWorker, ToWorker } from '../protocol';
import type { CalcEngine } from '../types';
import { runWorkerProgram } from '../workerProgram';
import { book, sheet, StandInEngine } from './support/engine';

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function start(loader?: () => Promise<CalcEngine>, pieceSize?: number) {
  const engine = new StandInEngine();
  const sent: FromWorker[] = [];
  let deliver: (message: ToWorker) => void = () => undefined;
  let loads = 0;
  runWorkerProgram(
    { post: (message) => sent.push(structuredClone(message)), onMessage: (run) => (deliver = run) },
    () => {
      loads += 1;
      return loader ? loader() : Promise.resolve(engine);
    },
    pieceSize,
  );
  const send = async (message: ToWorker) => {
    deliver(structuredClone(message));
    await settle();
  };
  return { engine, sent, send, deliver: (message: ToWorker) => deliver(message), loads: () => loads };
}

const load = (cells: Parameters<typeof sheet>[0], version = 1, careful = false): ToWorker => ({
  kind: 'load', book: book(), sheets: [['s1', sheet(cells)]], version, careful,
});
const edit = (set: [string, number | string | null][], version: number): ToWorker => ({
  kind: 'changes', changes: [{ kind: 'cells', sheet: 's1', set }], version, careful: false,
});
const shown = (value: number | string) => ({ value, text: String(value).toUpperCase() });

describe('the worker program', () => {
  test('calculates what it is given and posts every value, after saying that it runs', async () => {
    const worker = start();
    await worker.send(load([['r1:c1', 2], ['r2:c1', '=sum']]));
    expect(worker.sent).toEqual([
      { kind: 'running', version: 1 },
      { kind: 'values', version: 1, sheets: [['s1', [['r1:c1', shown(2)], ['r2:c1', shown(2)]]]], done: true },
    ]);
  });

  test('posts only what differs, and a cell without a value as gone', async () => {
    const worker = start();
    await worker.send(load([['r1:c1', 2], ['r2:c1', '=sum'], ['r3:c1', 'same']]));
    worker.sent.length = 0;
    await worker.send(edit([['r1:c1', null]], 2));
    expect(worker.sent.at(-1)).toEqual({
      kind: 'values', version: 2, sheets: [['s1', [['r2:c1', shown(0)], ['r1:c1', null]]]], done: true,
    });
  });

  test('says that it is done when nothing differs', async () => {
    const worker = start();
    await worker.send(load([['r1:c1', 2], ['r2:c1', '=nothing']]));
    worker.sent.length = 0;
    await worker.send(edit([['r1:c1', 2]], 2));
    expect(worker.sent).toEqual([{ kind: 'running', version: 2 }, { kind: 'values', version: 2, sheets: [], done: true }]);
  });

  test('takes an equal error for the same value', async () => {
    const worker = start();
    await worker.send(load([['r1:c1', '=ref:no:cell']]));
    await worker.send(edit([['r2:c1', 1]], 2));
    expect(worker.sent.at(-1)).toMatchObject({ sheets: [['s1', [['r2:c1', shown(1)]]]] });
  });

  test('posts the values of a removed sheet as gone', async () => {
    const worker = start();
    await worker.send(load([['r1:c1', 2]]));
    await worker.send({ kind: 'changes', changes: [{ kind: 'book', value: book([]) }], version: 2, careful: false });
    expect(worker.sent.at(-1)).toMatchObject({ sheets: [['s1', [['r1:c1', null]]]], done: true });
  });

  test('posts in pieces, and only the last says done', async () => {
    const worker = start(undefined, 2);
    const cells = [1, 2, 3, 4, 5].map((n): [string, number] => [`r${n}:c1`, n]);
    await worker.send({
      kind: 'load', book: book(['s1', 's2']), sheets: [['s1', sheet(cells)], ['s2', sheet([['r1:c1', 1]])]], version: 1, careful: false,
    });
    const pieces = worker.sent.filter((message) => message.kind === 'values');
    const sizes = pieces.map((piece) => piece.sheets.reduce((total, [, list]) => total + list.length, 0));
    expect(sizes).toEqual([2, 2, 2]);
    expect(pieces.map((piece) => piece.done)).toEqual([false, false, true]);
    const keys = pieces.flatMap((piece) => piece.sheets.flatMap(([id, list]) => list.map(([key]) => `${id}/${key}`)));
    expect(keys).toEqual(['s1/r1:c1', 's1/r2:c1', 's1/r3:c1', 's1/r4:c1', 's1/r5:c1', 's2/r1:c1']);
  });

  test('passes careful on', async () => {
    const worker = start();
    await worker.send(load([['r1:c1', '=boom']], 1, true));
    expect(worker.engine.calls.at(-1)).toEqual({ kind: 'calculate', careful: true });
    expect(worker.sent.at(-1)).toMatchObject({ kind: 'values' });
  });

  test('loads the engine once and keeps the order of messages while it loads', async () => {
    let ready: (engine: CalcEngine) => void = () => undefined;
    const engine = new StandInEngine();
    const worker = start(() => new Promise((resolve) => (ready = resolve)));
    worker.deliver(load([['r1:c1', 1]]));
    worker.deliver(edit([['r1:c1', 2]], 2));
    await settle();
    expect(worker.sent).toEqual([]);
    ready(engine);
    await settle();
    expect(worker.loads()).toBe(1);
    expect(engine.calls.map((call) => call.kind)).toEqual(['load', 'calculate', 'apply', 'calculate']);
    expect(worker.sent.map((message) => message.version)).toEqual([1, 1, 2, 2]);
  });

  test('reports an engine that throws and does not use it again', async () => {
    const worker = start();
    await worker.send(load([['r1:c1', '=boom']]));
    expect(worker.sent.at(-1)).toEqual({ kind: 'failed', version: 1, message: 'the engine stopped' });
    const calls = worker.engine.calls.length;
    await worker.send(edit([['r1:c1', 1]], 2));
    expect(worker.engine.calls.length).toBe(calls);
    expect(worker.sent.filter((message) => message.kind === 'failed')).toHaveLength(1);
  });

  test('reports an engine that does not load', async () => {
    const worker = start(() => Promise.reject(new Error('no engine')));
    await worker.send(load([]));
    expect(worker.sent).toEqual([{ kind: 'failed', version: 1, message: 'no engine' }]);
  });
});
