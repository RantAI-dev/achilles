import type { CalcBook, CalcChange, CalcSheet, CalcValue } from './types';

/** The messages between the page and the calculation worker. */
export type ToWorker =
  | { kind: 'load'; book: CalcBook; sheets: [string, CalcSheet][]; version: number; careful: boolean }
  | { kind: 'changes'; changes: CalcChange[]; version: number; careful: boolean };

/** Values that differ from the last ones, by sheet id; `null` when the cell has none any more. */
export type ValueDiff = [string, [string, CalcValue | null][]][];

export type FromWorker =
  /** The engine is there and the calculation starts, so its time cap does too. */
  | { kind: 'running'; version: number }
  | { kind: 'values'; version: number; sheets: ValueDiff; done: boolean }
  | { kind: 'failed'; version: number; message: string };

/** The page's end. `onError` covers a worker script that does not load. */
export interface CalcPort {
  post(message: ToWorker): void;
  onMessage(run: (message: FromWorker) => void): void;
  onError(run: (error: unknown) => void): void;
  terminate(): void;
}

/** The worker's end. */
export interface WorkerPort {
  post(message: FromWorker): void;
  onMessage(run: (message: ToWorker) => void): void;
}
