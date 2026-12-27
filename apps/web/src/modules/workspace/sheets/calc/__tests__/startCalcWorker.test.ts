import { describe, expect, test } from 'bun:test';
import type { FromWorker, ToWorker } from '../protocol';
import { startCalcWorker } from '../startCalcWorker';
import { book, sheet } from './support/engine';

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const scope = globalThis as unknown as Record<string, unknown>;

/** Runs `act` with some globals replaced, and puts them back. */
async function withGlobals(replaced: Record<string, unknown>, act: () => Promise<void> | void) {
  const before = Object.keys(replaced).map((name) => [name, scope[name]] as const);
  Object.assign(scope, replaced);
  try {
    await act();
  } finally {
    for (const [name, value] of before) scope[name] = value;
  }
}

describe('the real worker', () => {
  test('is started as a module and wrapped as a port', async () => {
    const made: FakeWorker[] = [];
    class FakeWorker {
      posted: unknown[] = [];
      terminated = false;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      onmessageerror: ((event: unknown) => void) | null = null;
      constructor(readonly url: URL, readonly options: unknown) {
        made.push(this);
      }
      postMessage(message: unknown) {
        this.posted.push(message);
      }
      terminate() {
        this.terminated = true;
      }
    }
    await withGlobals({ Worker: FakeWorker }, () => {
      const port = startCalcWorker();
      const [worker] = made;
      expect(worker.url.pathname.endsWith('/calc/calcWorker.ts')).toBe(true);
      expect(worker.options).toEqual({ type: 'module' });

      const answers: FromWorker[] = [];
      let errors = 0;
      port.onMessage((message) => answers.push(message));
      port.onError(() => (errors += 1));
      const message: ToWorker = { kind: 'changes', changes: [], version: 1, careful: false };
      port.post(message);
      worker.onmessage?.({ data: { kind: 'running', version: 1 } });
      worker.onerror?.(new Error('script did not load'));
      worker.onmessageerror?.({});
      port.terminate();

      expect(worker.posted).toEqual([message]);
      expect(answers).toEqual([{ kind: 'running', version: 1 }]);
      expect(errors).toBe(2);
      expect(worker.terminated).toBe(true);
    });
  });

  test('calculates with the engine it loads', async () => {
    const posted: FromWorker[] = [];
    await withGlobals({ postMessage: (message: FromWorker) => posted.push(message), onmessage: null }, async () => {
      await import('../calcWorker');
      const cells = sheet([['r1:c1', 6], ['r2:c1', '=`r1,c1`*7']]);
      (scope.onmessage as (event: { data: ToWorker }) => void)({
        data: { kind: 'load', book: book(), sheets: [['s1', cells]], version: 1, careful: false },
      });
      // The engine is WebAssembly that loads on the first message.
      const finished = () => posted.some((message) => message.kind === 'failed' || (message.kind === 'values' && message.done));
      for (let tries = 0; tries < 500 && !finished(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(posted.filter((message) => message.kind === 'failed')).toEqual([]);
    const values = posted.flatMap((message) => (message.kind === 'values' ? message.sheets : []));
    expect(Object.fromEntries(values.flatMap(([, found]) => found))['r2:c1']).toEqual({ value: 42, text: '42' });
  });
});
