import { describe, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCalmWatcher } from '../calm.ts';
import type { Act } from '../types.ts';

const PEOPLE = ['ana', 'ben', 'cleo'];
const T = 1_700_000_000_000;
const said = (who: string, name: string, at: number, detail?: Record<string, unknown>) =>
  `${JSON.stringify({ k: 'state', t: T + at, who, name, detail })}\n`;

function watched(run: (watcher: ReturnType<typeof openCalmWatcher>, say: (line: string) => void, dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'mrig-calm-'));
  try {
    const watcher = openCalmWatcher(dir, PEOPLE);
    watcher.markReady(T);
    run(watcher, (line) => appendFileSync(join(dir, 'events.ndjson'), line), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const act = (kind: Act['kind'], who: string, at: number): Act => ({ t: T + at, kind, room: 'calm', who });

describe('who said it', () => {
  test('only what the person who is reloading says is excused', () => {
    watched((watcher, say) => {
      watcher.noteAct(act('calm-reload-start', 'ana', 10_000));
      say(said('ana', 'disconnected', 11_000));
      say(said('ben', 'reconnecting', 12_000));
      watcher.noteAct(act('calm-reload-end', 'ana', 20_000));
      say(said('ana', 'reconnected', 30_000));
      expect(watcher.drainCounters()).toEqual({ disconnects: 1, reconnects: 2, strayDisconnects: 0, strayReconnects: 2 });
      const [minute] = watcher.flushMinutes(T + 63_000, () => ({ overloadState: 'off', resting: false, reloading: true }), 0);
      expect([minute!.strayDisconnects, minute!.strayReconnects]).toEqual([0, 2]);
    });
  });

  test('after the third failed try the person is excused no longer', () => {
    watched((watcher, say) => {
      watcher.noteAct(act('calm-reload-start', 'ben', 10_000));
      watcher.noteAct(act('calm-reload-failed', 'ben', 40_000));
      say(said('ben', 'disconnected', 41_000));
      expect(watcher.drainCounters().strayDisconnects).toBe(1);
    });
  });

  test('tells whether a client has said something since a time', () => {
    watched((watcher, say) => {
      say(said('cleo', 'reconnected', 5_000));
      expect(watcher.told('cleo', 'reconnected', T + 4_000)).toBe(true);
      expect(watcher.told('cleo', 'reconnected', T + 6_000)).toBe(false);
      expect(watcher.told('ana', 'reconnected', T)).toBe(false);
    });
  });

  test('what the run keeps about the person who stays, from being ready to leaving', () => {
    watched((watcher, say, dir) => {
      say(said('cleo', 'session', -100));
      say(said('cleo', 'signalReconnecting', 1000));
      say(said('cleo', 'quality', 1100));
      say(said('ana', 'participantDisconnected', 2000, { person: 'cleo', sid: 'x' }));
      say(said('ana', 'participantDisconnected', 2100, { person: 'ben', sid: 'x' }));
      say(said('ben', 'trackUnsubscribed', 3000, { from: 'cleo' }));
      say(said('ben', 'reconnected', 3100));
      watcher.markLeft(T + 4000);
      say(said('cleo', 'disconnected', 5000));
      watcher.drainCounters();
      const lines = readFileSync(join(dir, 'sessions.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as object);
      expect(lines).toEqual([
        { t: T + 1000, k: 'said', who: 'cleo', name: 'signalReconnecting' },
        { t: T + 2000, k: 'said', who: 'ana', name: 'participantDisconnected' },
        { t: T + 3000, k: 'said', who: 'ben', name: 'trackUnsubscribed' },
      ]);
    });
  });
});
