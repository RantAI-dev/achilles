import type { FromWorker, ToWorker, ValueDiff, WorkerPort } from './protocol';
import type { CalcEngine, CalcValue } from './types';

/** How many values one message holds at most, so the page never takes in a very large one. */
export const PIECE_SIZE = 2000;

type Values = Map<string, Map<string, CalcValue>>;

function same(a: CalcValue, b: CalcValue): boolean {
  if (a.text !== b.text) return false;
  if (typeof a.value === 'object') return typeof b.value === 'object' && a.value.error === b.value.error;
  return a.value === b.value;
}

function* differences(before: Values, after: Values): Generator<[string, string, CalcValue | null]> {
  for (const [sheet, values] of after) {
    const old = before.get(sheet);
    for (const [key, value] of values) {
      const known = old?.get(key);
      if (!known || !same(known, value)) yield [sheet, key, value];
    }
  }
  for (const [sheet, values] of before) {
    const now = after.get(sheet);
    for (const key of values.keys()) if (!now?.has(key)) yield [sheet, key, null];
  }
}

function postPieces(port: WorkerPort, version: number, before: Values, after: Values, pieceSize: number): void {
  let sheets: ValueDiff = [];
  let size = 0;
  const post = (done: boolean) => {
    port.post({ kind: 'values', version, sheets, done });
    sheets = [];
    size = 0;
  };
  for (const [sheet, key, value] of differences(before, after)) {
    // A full piece goes out only when more follows, so the last one can say it is done.
    if (size === pieceSize) post(false);
    if (sheets.at(-1)?.[0] !== sheet) sheets.push([sheet, []]);
    sheets[sheets.length - 1][1].push([key, value]);
    size += 1;
  }
  post(true);
}

/** What the worker does: it feeds the engine and posts the values that differ from the last ones. */
export function runWorkerProgram(port: WorkerPort, loadEngine: () => Promise<CalcEngine>, pieceSize = PIECE_SIZE): void {
  let engine: CalcEngine | null = null;
  let last: Values = new Map();
  let broken = false;
  let queue = Promise.resolve();

  const handle = async (message: ToWorker): Promise<void> => {
    if (broken) return;
    const { version } = message;
    try {
      engine ??= await loadEngine();
      port.post({ kind: 'running', version });
      if (message.kind === 'load') engine.load(message.book, message.sheets);
      else engine.apply(message.changes);
      // The engine may change its maps in place, so the last values are a copy.
      const values: Values = new Map([...engine.calculate(message.careful)].map(([sheet, cells]) => [sheet, new Map(cells)]));
      postPieces(port, version, last, values, pieceSize);
      last = values;
    } catch (error) {
      broken = true;
      const failed: FromWorker = { kind: 'failed', version, message: error instanceof Error ? error.message : String(error) };
      port.post(failed);
    }
  };

  port.onMessage((message) => {
    queue = queue.then(() => handle(message));
  });
}
