import { CellMap } from './cellMap';
import type { CalcPort, FromWorker, ToWorker } from './protocol';
import { isPlain, provisionalValue } from './provisional';
import type { CalcChange, CalcClient, CalcSnapshot, CalcState, CalcValue, StoredCell } from './types';

/** Changes made within one frame go to the worker together. */
export const FRAME_MS = 16;
const TIME_CAP_MS = 10_000;
/** Longer than the time cap: a new worker first has to fetch the engine. */
const LOAD_CAP_MS = 60_000;

export interface CalcClock {
  setTimeout(run: () => void, ms: number): number;
  clearTimeout(timer: number): void;
}

export interface CalcClientOptions {
  startWorker(): CalcPort;
  clock: CalcClock;
  /** The present state of the document, asked for when a new worker has to be loaded. */
  snapshot(): CalcState;
  /** How long one calculation may take. */
  timeCapMs?: number;
  /** How long a new worker may take before it starts to calculate. */
  loadCapMs?: number;
}

/** A cell changed since the last finished calculation. */
interface Stale {
  version: number;
  /** What to show meanwhile; `undefined` for the engine's last value. */
  value: CalcValue | null | undefined;
  /** `value` only stands in until the engine posts this cell. */
  held: boolean;
}

type Listener = (changed: { sheet: string; keys: string[] }[]) => void;

export function createCalcClient({
  startWorker, clock, snapshot, timeCapMs = TIME_CAP_MS, loadCapMs = LOAD_CAP_MS,
}: CalcClientOptions): CalcClient {
  let worker: CalcPort | null = null;
  /** The version the worker is calculating. */
  let running: number | null = null;
  let pending: CalcChange[] = [];
  let frame: number | null = null;
  let cap: number | null = null;

  let version = 0;
  /** The version the values belong to. */
  let shown = 0;
  let loaded = false;
  let failed = false;
  /** The one careful retry since a person's last change was posted is used up. */
  let recovered = false;
  let destroyed = false;
  /** The last finished calculation was careful, so the next ones are too: it kept the engine alive. */
  let careful = false;
  let runningCareful = false;
  /** A formula was set or cleared since changes last went out, so a calculation in full is worth a try. */
  let recheck = false;
  /** The cells that hold a formula. */
  const formulas = new CellMap<true>();
  /** No state has been marked stale since `load`. */
  let unmarked = false;
  let locale: string | undefined;

  /** The worker's last values, as it posted them. */
  const values = new CellMap<CalcValue>();
  const stale = new CellMap<Stale>();
  /** Values from an earlier worker that the present one has not posted. */
  const unconfirmed = new CellMap<true>();

  const listeners = new Set<Listener>();
  let changed = new CellMap<true>();
  let cached: CalcSnapshot = { status: 'loading', version: 0 };
  let told = cached;

  const present = (): CalcSnapshot => {
    const busy = running !== null || frame !== null;
    const status = busy ? (shown ? 'calculating' : 'loading') : failed ? 'failed' : loaded && shown === version ? 'ready' : 'loading';
    if (cached.status !== status || cached.version !== shown) cached = { status, version: shown };
    return cached;
  };

  const tell = () => {
    const cells = changed.keys();
    changed = new CellMap();
    if (destroyed || (cells.length === 0 && told === present())) return;
    told = present();
    for (const run of [...listeners]) {
      // An earlier one may have taken it off, or destroyed the client.
      if (!listeners.has(run)) continue;
      try {
        run(cells);
      } catch (error) {
        // Thrown again from a timer, so it is reported and neither the others nor the caller stop.
        clock.setTimeout(() => {
          throw error;
        }, 0);
      }
    }
  };

  const disarm = () => {
    if (cap !== null) clock.clearTimeout(cap);
    cap = null;
  };
  const arm = (ms: number) => {
    disarm();
    cap = clock.setTimeout(() => {
      cap = null;
      fail();
      tell();
    }, ms);
  };
  const unschedule = () => {
    if (frame !== null) clock.clearTimeout(frame);
    frame = null;
  };

  const stop = () => {
    disarm();
    const port = worker;
    worker = null;
    running = null;
    try {
      port?.terminate();
    } catch {
      // A worker that cannot be terminated is left alone; its messages are ignored.
    }
  };

  const send = (port: CalcPort, message: ToWorker, ms: number) => {
    running = message.version;
    runningCareful = message.careful;
    arm(ms);
    port.post(message);
  };

  const markStale = (sheet: string, key: string, cell: StoredCell | null) => {
    const before = stale.get(sheet, key)?.value;
    const entry: Stale =
      cell === null || isPlain(cell)
        ? { version, value: cell === null ? null : provisionalValue(cell, locale), held: false }
        : { version, value: before, held: before !== undefined };
    stale.set(sheet, key, entry);
    changed.set(sheet, key, true);
  };

  const noteFormula = (sheet: string, key: string, cell: StoredCell | null) => {
    const formula = cell !== null && !isPlain(cell);
    if (formula || formulas.get(sheet, key)) recheck = true;
    if (formula) formulas.set(sheet, key, true);
    else formulas.delete(sheet, key);
  };

  /** Loads a new worker with the present state, which holds every change made so far. */
  function start(withCare: boolean): void {
    unschedule();
    pending = [];
    recheck = false;
    try {
      const port = startWorker();
      worker = port;
      port.onMessage((message) => {
        if (worker === port) receive(message);
      });
      port.onError(() => {
        if (worker !== port) return;
        fail();
        tell();
      });
      const state = snapshot();
      locale = state.book.locale;
      if (unmarked) {
        for (const [id, sheet] of state.sheets) for (const [key, cell] of sheet.cells) markStale(id, key, cell);
        unmarked = false;
      }
      formulas.clear();
      for (const [id, sheet] of state.sheets) for (const [key, cell] of sheet.cells) if (!isPlain(cell)) formulas.set(id, key, true);
      unconfirmed.clear();
      for (const [sheet, key] of values.entries()) unconfirmed.set(sheet, key, true);
      if (worker === port) send(port, { kind: 'load', book: state.book, sheets: state.sheets, version, careful: withCare }, loadCapMs);
    } catch {
      fail();
    }
  }

  function fail(): void {
    stop();
    unschedule();
    if (!recovered) {
      recovered = true;
      start(true);
      return;
    }
    failed = true;
    // Changes made after the worker was loaded still get their one try.
    if (pending.length > 0) schedule();
  }

  function schedule(): void {
    if (running === null && frame === null) frame = clock.setTimeout(flush, FRAME_MS);
  }

  function flush(): void {
    frame = null;
    if (!worker) {
      // Only a failed client has no worker: one careful try, and no second one.
      recovered = failed;
      start(failed);
    } else if (pending.length > 0) {
      const changes = pending;
      pending = [];
      recovered = false;
      const withCare = careful && !recheck;
      recheck = false;
      try {
        send(worker, { kind: 'changes', changes, version, careful: withCare }, timeCapMs);
      } catch {
        fail();
      }
    }
    tell();
  }

  function finish(done: number): void {
    disarm();
    running = null;
    failed = false;
    careful = runningCareful;
    shown = done;
    for (const [sheet, key] of unconfirmed.entries()) {
      values.delete(sheet, key);
      changed.set(sheet, key, true);
    }
    unconfirmed.clear();
    for (const [sheet, key, entry] of stale.entries()) {
      if (entry.version > done) continue;
      stale.delete(sheet, key);
      changed.set(sheet, key, true);
    }
    if (pending.length > 0) schedule();
  }

  function receive(message: FromWorker): void {
    // Anything but the running calculation is older than what is shown or already given up.
    if (message.version !== running) return;
    if (message.kind === 'running') {
      arm(timeCapMs);
      return;
    }
    if (message.kind === 'failed') {
      fail();
      tell();
      return;
    }
    for (const [sheet, cells] of message.sheets) {
      for (const [key, value] of cells) {
        if (value === null) values.delete(sheet, key);
        else values.set(sheet, key, value);
        unconfirmed.delete(sheet, key);
        changed.set(sheet, key, true);
        const entry = stale.get(sheet, key);
        if (!entry) continue;
        if (entry.version <= message.version) stale.delete(sheet, key);
        else if (entry.held) stale.set(sheet, key, { version: entry.version, value: undefined, held: false });
      }
    }
    if (message.done) finish(message.version);
    else arm(timeCapMs);
    tell();
  }

  return {
    load() {
      if (destroyed) return;
      stop();
      version += 1;
      loaded = true;
      failed = false;
      recovered = false;
      unmarked = true;
      for (const [sheet, key] of stale.entries()) changed.set(sheet, key, true);
      stale.clear();
      start(false);
      tell();
    },
    change(changes) {
      // Before `load` there is nothing to add to: the snapshot will hold these.
      if (destroyed || !loaded || changes.length === 0) return;
      version += 1;
      for (const change of changes) {
        pending.push(change);
        if (change.kind === 'book') locale = change.value.locale;
        else if (change.kind === 'cells') {
          for (const [key, cell] of change.set) {
            markStale(change.sheet, key, cell);
            noteFormula(change.sheet, key, cell);
          }
        }
      }
      schedule();
      tell();
    },
    valueOf(sheet: string, key: string) {
      const value = stale.get(sheet, key)?.value;
      return value !== undefined ? value : (values.get(sheet, key) ?? null);
    },
    isStale: (sheet, key) => failed || stale.get(sheet, key) !== undefined,
    getSnapshot: present,
    subscribe(run) {
      if (!destroyed) listeners.add(run);
      return () => {
        listeners.delete(run);
      };
    },
    retry() {
      if (destroyed || !loaded) return;
      stop();
      recovered = false;
      start(false);
      tell();
    },
    destroy() {
      destroyed = true;
      stop();
      unschedule();
      listeners.clear();
    },
  };
}
