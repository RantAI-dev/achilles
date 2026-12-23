import { createCalcClient, type CalcClock } from '../../calcClient';
import type { CalcPort, FromWorker, ToWorker } from '../../protocol';
import type { CalcBook, CalcChange, CalcSheet, CalcValue, StoredCell } from '../../types';
import { runWorkerProgram } from '../../workerProgram';
import { book, sheet, StandInEngine, TestDocument } from './engine';

export const FRAME = 16;
export const TIME_CAP = 1000;
export const LOAD_CAP = 5000;

export class FakeClock implements CalcClock {
  private now = 0;
  private next = 1;
  private timers = new Map<number, { at: number; run: () => void }>();

  setTimeout(run: () => void, ms: number): number {
    this.timers.set(this.next, { at: this.now + ms, run });
    return this.next++;
  }

  clearTimeout(timer: number): void {
    this.timers.delete(timer);
  }

  get pending(): number {
    return this.timers.size;
  }

  advance(ms: number): void {
    const until = this.now + ms;
    for (;;) {
      const due = [...this.timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = due[1].at;
      due[1].run();
    }
    this.now = until;
  }
}

/** A worker that runs the real program, with messages that move only when the test says so. */
export class FakeWorker {
  readonly received: ToWorker[] = [];
  readonly engine = new StandInEngine();
  terminated = false;
  postedAfterTerminate = 0;
  /** A hanging worker takes a message and never answers. */
  hangs = false;
  private inbox: ToWorker[] = [];
  private outbox: FromWorker[] = [];
  private toProgram: (message: ToWorker) => void = () => undefined;
  toPage: (message: FromWorker) => void = () => undefined;
  private onError: (error: unknown) => void = () => undefined;

  constructor(pieceSize?: number) {
    runWorkerProgram(
      { post: (message) => this.outbox.push(structuredClone(message)), onMessage: (run) => (this.toProgram = run) },
      () => Promise.resolve(this.engine),
      pieceSize,
    );
  }

  readonly port: CalcPort = {
    post: (message) => {
      if (this.terminated) this.postedAfterTerminate += 1;
      this.received.push(structuredClone(message));
      this.inbox.push(structuredClone(message));
    },
    onMessage: (run) => (this.toPage = run),
    onError: (run) => (this.onError = run),
    terminate: () => (this.terminated = true),
  };

  crash(): void {
    this.onError(new Error('the worker stopped'));
  }

  /** Delivers an answer that was on its way when the worker was terminated. */
  late(): void {
    const answer = this.terminated ? this.outbox.shift() : undefined;
    if (answer) this.toPage(answer);
  }

  /** Moves one step: gives the program what was posted, or gives the page one answer. */
  async step(): Promise<boolean> {
    if (this.terminated) return false;
    const answer = this.outbox.shift();
    if (answer) {
      this.toPage(answer);
      return true;
    }
    const message = this.hangs ? undefined : this.inbox.shift();
    if (!message) return false;
    this.toProgram(message);
    await new Promise((resolve) => setTimeout(resolve, 0));
    return true;
  }
}

export interface HarnessOptions {
  sheets?: [string, CalcSheet][];
  book?: CalcBook;
  pieceSize?: number;
  /** Set up each new worker, counted from 0. */
  prepare?: (worker: FakeWorker, index: number) => void;
}

export function harness({ sheets = [], book: first = book(), pieceSize, prepare }: HarnessOptions = {}) {
  const clock = new FakeClock();
  const document = new TestDocument();
  document.load(first, sheets);
  const workers: FakeWorker[] = [];
  const client = createCalcClient({
    clock,
    timeCapMs: TIME_CAP,
    loadCapMs: LOAD_CAP,
    snapshot: () => document.snapshot(),
    startWorker: () => {
      const worker = new FakeWorker(pieceSize);
      prepare?.(worker, workers.length);
      workers.push(worker);
      return worker.port;
    },
  });
  /** What the screen does: the document changes, then the client hears of it. */
  const change = (...changes: CalcChange[]) => {
    document.apply(changes);
    client.change(changes);
  };
  const set = (...cells: [string, StoredCell | null][]) => change({ kind: 'cells', sheet: 's1', set: cells });
  /** Lets frames pass and messages move until nothing is left; no time cap is reached. */
  const run = async () => {
    for (let turn = 0; turn < 10_000; turn += 1) {
      clock.advance(FRAME);
      let moved = false;
      for (const worker of workers) while (await worker.step()) moved = true;
      if (!moved) return;
    }
    throw new Error('the client never came to rest');
  };
  return { client, clock, document, workers, change, set, run, last: () => workers[workers.length - 1] };
}

export const value = (v: CalcValue['value'], text = String(v).toUpperCase()): CalcValue => ({ value: v, text });

export async function opened(cells: [string, StoredCell][], options: HarnessOptions = {}) {
  const world = harness({ sheets: [['s1', sheet(cells)]], ...options });
  world.client.load();
  await world.run();
  const read = (key: string) => world.client.valueOf('s1', key);
  const stale = (key: string) => world.client.isStale('s1', key);
  return { ...world, read, stale };
}
