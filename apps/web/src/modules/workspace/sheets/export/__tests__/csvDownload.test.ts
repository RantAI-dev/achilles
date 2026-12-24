// The order of a CSV download over a fake session: write the open cell, wait until the server has
// every change, ask for the file, open it. And what is said when one of these does not happen.
import { describe, expect, it } from 'bun:test';
import { ApiError } from '../../../../../api/errors';
import type { SheetExport } from '../../../../../api/clients/sheetExports';
import type { DocSnapshot } from '../../../../../lib/docSync/types';
import { EXPORT_FAILED, NOT_SAVED, SAVE_WAIT_MS, startCsvDownload, type CsvDownload } from '../csvDownload';

const CLEAN: DocSnapshot = {
  phase: 'live',
  doc: null,
  generation: 1,
  role: 'editor',
  editable: true,
  online: true,
  unsent: 0,
  notice: null,
  recovery: null,
};

const FILE: SheetExport = { id: 'e1', format: 'csv', filename: 'Budget.csv', url: 'https://storage.test/e1', urlExpiresAt: '' };

function fake(options: { start?: Partial<DocSnapshot>; write?: boolean; answer?: () => Promise<SheetExport> } = {}) {
  let snapshot: DocSnapshot = { ...CLEAN, ...options.start };
  const listeners = new Set<() => void>();
  const log: string[] = [];
  const signals: AbortSignal[] = [];
  const state = { writing: false };
  const abort = new AbortController();
  const parts: CsvDownload = {
    session: {
      getSnapshot: () => snapshot,
      subscribe: (run) => {
        listeners.add(run);
        return () => void listeners.delete(run);
      },
    },
    write: () => {
      log.push('write');
      return options.write ?? true;
    },
    writing: () => state.writing,
    request: (signal) => {
      log.push('request');
      signals.push(signal);
      return options.answer ? options.answer() : Promise.resolve(FILE);
    },
    open: (url, filename) => void log.push(`open ${url} ${filename}`),
    signal: abort.signal,
  };
  const change = (patch: Partial<DocSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const run of [...listeners]) run();
  };
  return { parts, log, signals, state, abort, change, listeners };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function run(parts: CsvDownload): Promise<string | null> {
  const started = startCsvDownload(parts);
  if (started === false) throw new Error('not started');
  return started;
}

describe('a CSV download', () => {
  it('writes, waits for the server, asks and opens, in that order', async () => {
    const f = fake();
    f.parts.write = () => {
      f.log.push('write');
      f.change({ unsent: 1 });
      return true;
    };
    const done = run(f.parts);
    await tick();
    expect(f.log).toEqual(['write']);
    f.change({ unsent: 0 });
    expect(await done).toBeNull();
    expect(f.log).toEqual(['write', 'request', 'open https://storage.test/e1 Budget.csv']);
    expect(f.listeners.size).toBe(0);
  });

  it('does nothing at all when the open cell cannot be written', async () => {
    const f = fake({ write: false });
    expect(startCsvDownload(f.parts)).toBe(false);
    await tick();
    expect(f.log).toEqual(['write']);
  });

  it('waits while a large change is still being written', async () => {
    const f = fake();
    f.state.writing = true;
    const done = run(f.parts);
    await tick();
    f.change({ unsent: 0 });
    expect(f.log).toEqual(['write']);
    // Nothing of the session changes when the last part wrote nothing.
    f.state.writing = false;
    expect(await done).toBeNull();
    expect(f.log).toContain('request');
  });

  it.each(['viewer', 'commenter'] as const)('has nothing to wait for as a %s', async (role) => {
    const f = fake({ start: { role, editable: false, phase: 'reconnecting' } });
    expect(await run(f.parts)).toBeNull();
    expect(f.log).toContain('request');
  });

  it.each([
    ['the browser goes offline', { online: false, phase: 'reconnecting' as const }],
    ['a change is refused', { notice: { kind: 'changeRefused', why: 'invalid' } as const }],
    ['the right to write is lost', { notice: { kind: 'accessLost', canRead: true } as const }],
    ['the person is signed out', { notice: { kind: 'signedOut' } as const }],
    ['the sign-in is refused', { notice: { kind: 'connectionRefused' } as const }],
    ['the change cannot be sent', { notice: { kind: 'cannotSend' } as const }],
    ['a change is taken back as unsaved work', { unsent: 0, recovery: { blocks: [], deletionsLost: true } }],
  ])('asks for nothing and says so when %s', async (_what, patch) => {
    const f = fake({ start: { unsent: 1 } });
    const done = run(f.parts);
    await tick();
    f.change(patch);
    expect(await done).toBe(NOT_SAVED);
    expect(f.log).toEqual(['write']);
    expect(f.listeners.size).toBe(0);
  });

  it('gives up after the wait, and says so', async () => {
    expect(SAVE_WAIT_MS).toBe(15_000);
    const f = fake({ start: { unsent: 1 } });
    f.parts.waitMs = 5;
    expect(await run(f.parts)).toBe(NOT_SAVED);
    expect(f.log).toEqual(['write']);
    expect(f.listeners.size).toBe(0);
  });

  it('goes on waiting while the session is only between two connections', async () => {
    const f = fake({ start: { unsent: 1 } });
    const done = run(f.parts);
    f.change({ phase: 'reconnecting' });
    await tick();
    f.change({ phase: 'live', unsent: 0 });
    expect(await done).toBeNull();
  });

  it('ends silently when the screen closes while it waits', async () => {
    const f = fake({ start: { unsent: 1 } });
    const done = run(f.parts);
    await tick();
    f.abort.abort();
    expect(await done).toBeNull();
    expect(f.listeners.size).toBe(0);
    f.change({ unsent: 0 });
    await tick();
    expect(f.log).toEqual(['write']);
  });

  it.each([
    ['answers', (resolve: (file: SheetExport) => void) => resolve(FILE)],
    ['fails', (_: unknown, reject: (error: Error) => void) => reject(new ApiError({ status: 500, code: 'internal', message: 'm' }))],
  ])('opens nothing and says nothing when the screen closed before the request %s', async (_what, settle) => {
    let end: () => void = () => {};
    const f = fake({ answer: () => new Promise((resolve, reject) => void (end = () => settle(resolve, reject))) });
    const done = run(f.parts);
    await tick();
    f.abort.abort();
    expect(f.signals[0].aborted).toBe(true);
    end();
    expect(await done).toBeNull();
    expect(f.log).toEqual(['write', 'request']);
  });

  const failure = (status: number, retryAfterSeconds: number | null = null) =>
    new ApiError({ status, code: 'x', message: 'SERVER TEXT', retryAfterSeconds });

  it.each([
    ['a deleted sheet', failure(400), 'That sheet is no longer in this file, so open another tab and download that one.'],
    ['no access', failure(404), 'This sheet is gone or you no longer have access to it, so ask its owner.'],
    ['too large', failure(413), 'This sheet is too large to download as CSV, so move part of it to another sheet and try again.'],
    ['one download too many', failure(429, 30), 'You can start another download in 30 seconds.'],
    ['one too many without a time', failure(429), 'You can start another download in a moment.'],
    ['a busy server', failure(503, 1), 'The server is busy, so try again in 1 second.'],
    ['a busy server that names no time', failure(503), 'The server is busy, so try again in a moment.'],
    ['anything else', failure(500), EXPORT_FAILED],
    ['a fault of the page', new Error('SERVER TEXT'), EXPORT_FAILED],
  ])('has one sentence for %s', async (_what, error, text) => {
    const f = fake({ answer: () => Promise.reject(error) });
    expect(await run(f.parts)).toBe(text);
    expect(f.log).toEqual(['write', 'request']);
  });

  it('opens the address it has checked, not the text it was given', async () => {
    const f = fake({ answer: () => Promise.resolve({ ...FILE, url: '  https://storage.test/e1  ' }) });
    expect(await run(f.parts)).toBeNull();
    expect(f.log).toContain('open https://storage.test/e1 Budget.csv');
  });

  it.each(['http://storage.test/e1', '/v1/files/e1?sig=2'])('opens %s', async (url) => {
    const f = fake({ answer: () => Promise.resolve({ ...FILE, url }) });
    expect(await run(f.parts)).toBeNull();
    expect(f.log).toContain(`open ${url} Budget.csv`);
  });

  it.each(['javascript:alert(1)', 'data:text/csv,a', 'mailto:a@b.test', '//elsewhere.test/e1', '/\\elsewhere.test', '/\t/elsewhere.test/e1', '/\n/elsewhere.test/e1', 'e1', ''])(
    'does not open %s',
    async (url) => {
      const f = fake({ answer: () => Promise.resolve({ ...FILE, url }) });
      expect(await run(f.parts)).toBe(EXPORT_FAILED);
      expect(f.log).toEqual(['write', 'request']);
    },
  );
});
