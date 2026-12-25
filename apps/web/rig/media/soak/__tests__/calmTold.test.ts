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
const context = () => ({ overloadState: 'off' as const, resting: false, reloading: false });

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
      say(said('ben', 'disconnected', 46_000));
      expect(watcher.drainCounters().strayDisconnects).toBe(1);
      const [minute] = watcher.flushMinutes(T + 63_000, context, 0);
      expect(minute!.strayDisconnects).toBe(1);
    });
  });

  test('a page whose clock is 4 s off is still the person who is reloading, at 6 s it is not', () => {
    const stray = (who: string, at: number) => {
      let count = -1;
      watched((watcher, say) => {
        watcher.noteAct(act('calm-reload-start', 'ana', 100_000));
        watcher.noteAct(act('calm-reload-end', 'ana', 110_000));
        say(said(who, 'disconnected', at));
        count = watcher.drainCounters().strayDisconnects;
      });
      return count;
    };
    expect([stray('ana', 96_000), stray('ana', 114_000)]).toEqual([0, 0]);
    expect([stray('ana', 94_000), stray('ana', 116_000)]).toEqual([1, 1]);
    expect([stray('ben', 96_000), stray('ben', 114_000)]).toEqual([1, 1]);
  });

  test('what is said in the last seconds before the leaving is the leaving', () => {
    watched((watcher, say, dir) => {
      watcher.markLeft(T + 100_000);
      // A page 4 s behind stamps its own leaving before the calm room began to leave.
      say(said('cleo', 'disconnected', 96_000));
      say(said('cleo', 'disconnected', 104_000));
      expect(watcher.drainCounters().disconnects).toBe(0);
      say(said('cleo', 'disconnected', 94_000));
      expect(watcher.drainCounters().disconnects).toBe(1);
      const lines = readFileSync(join(dir, 'sessions.ndjson'), 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as { t: number }).t);
      expect(lines).toEqual([T + 94_000]);
    });
  });

  test('a page that never came back does not void the minutes after it', () => {
    watched((watcher, say) => {
      watcher.noteAct(act('calm-reload-start', 'ben', -30_000));
      watcher.noteAct(act('calm-reload-failed', 'ben', -10_000));
      for (let at = 0; at <= 60_000; at += 50) {
        for (const who of ['ana', 'cleo']) say(`${JSON.stringify({ k: 'painted', t: T + at, who, source: 'camera', stamp: 0 })}\n`);
      }
      const [minute] = watcher.flushMinutes(T + 63_000, context, 0);
      expect(minute!.voidReason).toBeUndefined();
    });
  });

  test('a minute says how long a part of each sound it judged', () => {
    watched((watcher, say) => {
      say(`${JSON.stringify({ k: 'melody-start', t: T + 1000, who: 'ben', source: 'microphone', person: 2, ctx: 0 })}\n`);
      const [minute] = watcher.flushMinutes(T + 63_000, context, 0);
      const way = minute!.ways!.find((w) => w.viewer === 'ana' && w.from === 'ben')!;
      expect([way.soundGoneMs, way.soundJudgedMs]).toEqual([56_000, 56_000]);
    });
  });

  test('tells when a client last said something', () => {
    watched((watcher, say) => {
      say(said('cleo', 'reconnected', 5_000));
      expect(watcher.saidAt('cleo', 'reconnected')).toBe(T + 5_000);
      say(said('cleo', 'reconnected', 8_000));
      expect(watcher.saidAt('cleo', 'reconnected')).toBe(T + 8_000);
      expect(watcher.saidAt('ana', 'reconnected')).toBe(-Infinity);
    });
  });

  test('what the run keeps about the person who stays, from being ready to leaving', () => {
    watched((watcher, say, dir) => {
      say(said('cleo', 'signalReconnecting', -100));
      // Nothing reads which connection a session is on.
      say(said('cleo', 'session', 500));
      say(said('cleo', 'signalReconnecting', 1000));
      say(said('cleo', 'quality', 1100));
      say(said('ana', 'participantDisconnected', 2000, { person: 'cleo', sid: 'x' }));
      say(said('ana', 'participantDisconnected', 2100, { person: 'ben', sid: 'x' }));
      say(said('ben', 'trackUnsubscribed', 3000, { from: 'cleo' }));
      say(said('ben', 'reconnected', 3100));
      watcher.markLeft(T + 9000);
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
