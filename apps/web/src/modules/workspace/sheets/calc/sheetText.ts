/**
 * The text of formulas on the page: WebAssembly without the engine, fetched when a sheet asks for
 * it. A trap leaves an instance unusable, so it is dropped and a new one gets the structure again.
 */
import type { SheetStructure, SheetText } from './types';

/** One instance's text functions, JSON in and out as `achilles-sheet-text-wasm` writes it. */
export interface TextHandle {
  setStructure(structure: string): void;
  shownNames(): string;
  toStable(text: string, sheet: string): string;
  toA1(stored: string, sheet: string): string;
  retarget(text: string, sheet: string, caret: number, next: string): string;
  filterCells(condition: string, cells: string): string;
}

export interface TextOutput {
  /** A handle with no structure yet, on the present instance. */
  open(): TextHandle;
  /** Drops the instance, so that the next `open` makes another; handles on it are dead. */
  discard(): void;
}

type BunLike = { file(path: string | URL): { arrayBuffer(): Promise<ArrayBuffer> } };

async function load(): Promise<TextOutput> {
  const mod = await import('@/generated/sheet-text/sheet_text.js');
  const bun = (globalThis as { Bun?: BunLike }).Bun;
  if (bun) {
    // Bun's fetch cannot read the file:// URL the web glue defaults to, so hand it the bytes.
    const bytes = await bun.file(new URL('../../../../generated/sheet-text/sheet_text_bg.wasm', import.meta.url)).arrayBuffer();
    mod.initSync({ module: new WebAssembly.Module(bytes) });
  } else {
    await mod.default();
  }
  return { open: () => new mod.SheetTexts(), discard: () => mod.__wbg_reset_state() };
}

let cached: Promise<TextOutput> | null = null;

export function loadTextOutput(): Promise<TextOutput> {
  cached ??= load().catch((error: unknown) => {
    cached = null;
    throw error;
  });
  return cached;
}

/** Half a surrogate pair is no text the other side can read: it crosses as the mark for that. */
const wellFormed = (_key: string, value: unknown) => (typeof value === 'string' ? value.replace(/\p{Cs}/gu, '\uFFFD') : value);

/** How often an instance was dropped: a handle from before is on the old one. */
let dropped = 0;

export function createSheetText(loadOutput: () => Promise<TextOutput> = loadTextOutput): SheetText {
  let status: ReturnType<SheetText['getSnapshot']> = 'loading';
  let output: TextOutput | null = null;
  let held: { handle: TextHandle; at: number } | null = null;
  /** The structure set last, as it crosses. */
  let structure: string | null = null;
  let names: ReadonlyMap<string, string> | null = null;
  const listeners = new Set<() => void>();

  const tell = () => {
    for (const run of [...listeners]) run();
  };
  const become = (next: typeof status) => {
    status = next;
    tell();
  };

  /** What `call` answers with the structure in place, or `otherwise` while there is no instance to ask. */
  function ask<T>(call: (handle: TextHandle) => T, otherwise: T): T {
    if (!output) return otherwise;
    try {
      if (held?.at !== dropped) {
        held = { handle: output.open(), at: dropped };
        if (structure !== null) held.handle.setStructure(structure);
      }
      return call(held.handle);
    } catch {
      held = null;
      dropped += 1;
      try {
        output.discard();
      } catch {
        // There is no new instance to be had until `retry`, and a render may be what is asking.
        output = null;
        status = 'failed';
        queueMicrotask(tell);
      }
      return otherwise;
    }
  }

  const start = () => {
    loadOutput().then(
      (loaded) => {
        output = loaded;
        become('ready');
      },
      () => become('failed'),
    );
  };
  start();

  return {
    getSnapshot: () => status,
    subscribe(run) {
      listeners.add(run);
      return () => {
        listeners.delete(run);
      };
    },
    retry() {
      if (status !== 'failed') return;
      output = null;
      held = null;
      become('loading');
      start();
    },
    setStructure(next: SheetStructure) {
      structure = JSON.stringify(next);
      names = null;
      // A new handle takes the structure as it opens.
      if (held?.at === dropped) ask((handle) => handle.setStructure(structure!), undefined);
    },
    shownNames() {
      names ??= ask<ReadonlyMap<string, string> | null>((handle) => new Map(JSON.parse(handle.shownNames()) as [string, string][]), null);
      return names ?? new Map();
    },
    toStable: (text, sheet) =>
      ask<ReturnType<SheetText['toStable']>>((handle) => JSON.parse(handle.toStable(text, sheet)), { error: 'syntax' }),
    toA1: (stored, sheet) => ask((handle) => handle.toA1(stored, sheet), stored),
    filterCells: (condition, cells) =>
      ask<boolean[] | null>((handle) => {
        const passed = handle.filterCells(JSON.stringify(condition, wellFormed), JSON.stringify(cells, wellFormed));
        return Array.from(passed, (one) => one === '1');
      }, null),
    retarget: (text, sheet, caret, next) =>
      ask<ReturnType<SheetText['retarget']>>((handle) => JSON.parse(handle.retarget(text, sheet, caret, JSON.stringify(next))), { text, caret }),
  };
}
