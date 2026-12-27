import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunOptions, RunResult, WatchedStep } from '../../run/result';
import { measuredOf, resultOf, rigRuns } from '../connect';
import { timelineOf } from '../timeline';
import { recipe } from './made';

const timeline = timelineOf(['rate400']);

function watched(viewer: string, from: string, more: Partial<WatchedStep> = {}): WatchedStep {
  return {
    viewer,
    from,
    picture: { frozenMs: 700, longestGapMs: 700, picturesPerSecond: 14, unreadableShare: 0 },
    browserFrozenMs: null,
    sound: { goneMs: 120, longestGapMs: 120, stretchedMs: 30, pausedMs: 0, unsteady: false, sources: 'agrees' },
    filledIn: { percent: 0.5 },
    lipSync: { result: 'ok', seconds: [], medianMs: -20, p95Ms: -20, worstMs: -20, jumpShare: 0 },
    back: null,
    wrongPictures: [],
    wrongMelody: [],
    askedHeight: 360,
    ...more,
  };
}

function rig(steps: WatchedStep[][], more: Partial<RunResult> = {}): RunResult {
  return {
    out: '/x',
    recipe: 'livekit',
    browser: 'chrome',
    size: 'small',
    people: ['ana', 'ben'],
    shaped: 'ana',
    versions: { server: '1', browser: 'Chrome', client: null },
    failed: null,
    serverStarted: true,
    strangers: [],
    validity: { valid: true, reasons: [] },
    steps: steps.map((w, i) => ({ mark: { step: timeline[i]!.step, start: 0, end: 1 }, load: 1, freeMemoryMb: 1, serverCpu: null, watched: w })),
    loopback: { browser: 'chrome', medianMs: 45, worstMs: 60, load: 1 },
    cpu: { ana: { periods: 200, throttled: 4, usedMs: 30_000 } },
    serverCpu: null,
    serverCpus: 1,
    ...more,
  };
}

const pick = (result: RunResult, label: string, metric: string, who = 'ana sees ben') =>
  measuredOf(result, timeline).find((v) => v.label === label && v.metric === metric && v.who === who)!;

describe('a run of the rig as numbers', () => {
  const clean = [watched('ana', 'ben'), watched('ben', 'ana')];
  const shaped = [
    watched('ana', 'ben', { back: { toTop: { ms: 45_000, never: true }, toPicture: { ms: 90, never: false }, toSound: null } }),
    watched('ben', 'ana', { filledIn: { percent: null, reason: 'no-fields' }, lipSync: { result: 'clock', jumpShare: 1 } }),
  ];

  test('has the judged metrics of every part and track', () => {
    const values = measuredOf(rig([clean, shaped, clean]), timeline);
    // Two tracks: lip sync and stretched sound on both clean parts, seven metrics on the rate step.
    expect(values).toHaveLength(2 * (2 + 7 + 2));
    const stretched = values.filter((v) => v.metric === 'stretchedMs' && v.who === 'ana sees ben');
    expect(stretched.map((v) => v.label)).toEqual(['clean', 'rate400', 'clean after rate400']);
    expect(pick(rig([clean, shaped, clean]), 'rate400', 'frozenMs').value).toBe(700);
    expect(pick(rig([clean, shaped, clean]), 'clean after rate400', 'lipSyncMs').value).toBe(-20);
  });

  test('marks the tracks that cross the link of the shaped person', () => {
    const three = [watched('ana', 'ben'), watched('ben', 'ana'), watched('ben', 'cleo')];
    const result = rig([three], { people: ['ana', 'ben', 'cleo'], shaped: 'ana' });
    const slow = (who: string) => pick(result, 'clean', 'lipSyncMs', who).slowLink;
    expect([slow('ana sees ben'), slow('ben sees ana'), slow('ben sees cleo')]).toEqual([true, true, false]);
  });

  test('says never for what the server did not give, and nothing for what was not measured', () => {
    const result = rig([clean, shaped, clean]);
    expect(pick(result, 'rate400', 'backToTopMs').value).toBe(null);
    expect(pick(result, 'rate400', 'filledPercent', 'ben sees ana').value).toBe(undefined);
    expect(pick(result, 'rate400', 'lipSyncMs', 'ben sees ana').value).toBe(undefined);
  });

  test('says never for the steps a failed run did not reach and for a track without a row', () => {
    const cut = rig([[watched('ana', 'ben')]], { failed: 'the server stopped' });
    expect(pick(cut, 'rate400', 'frozenMs').value).toBe(null);
    expect(pick(cut, 'clean', 'lipSyncMs', 'ben sees ana').value).toBe(null);
  });

  test('says never for sound that nobody sent in a failed run, and nothing in one that went well', () => {
    const mute = [[watched('ana', 'ben')], [watched('ana', 'ben', { sound: null })]];
    expect(pick(rig(mute, { failed: 'the server stopped' }), 'rate400', 'goneMs').value).toBe(null);
    expect(pick(rig(mute), 'rate400', 'goneMs').value).toBe(undefined);
  });

  test('says nothing for a window that did not fit', () => {
    const short = watched('ana', 'ben', { lipSync: { result: 'short', jumpShare: null } });
    expect(pick(rig([[short]]), 'clean', 'lipSyncMs').value).toBe(undefined);
  });

  test('says nothing about sound while the sound device paused too often, but what was taken out', () => {
    const sound = { goneMs: 400, longestGapMs: 200, stretchedMs: 30, pausedMs: 700, unsteady: true, sources: 'agrees' as const };
    const result = rig([clean, [watched('ana', 'ben', { sound }), watched('ben', 'ana')], clean]);
    expect(['goneMs', 'stretchedMs'].map((metric) => pick(result, 'rate400', metric).value)).toEqual([undefined, undefined]);
    expect(pick(result, 'rate400', 'goneMs', 'ben sees ana').value).toBe(120);
    expect(resultOf(result, timeline).sound).toContainEqual({ label: 'rate400', step: 'rate400', who: 'ana sees ben', pausedMs: 700, sources: 'agrees' });
  });

  test('has lip sync after a slow step for the tracks on the slow link only', () => {
    const came = (result: 'ok' | 'never' | 'short' | 'late') => ({
      toTop: { ms: 1, never: false },
      toPicture: { ms: 1, never: false },
      toSound: null,
      lipSync: result === 'ok'
        ? { result, seconds: [], medianMs: 70, p95Ms: 70, worstMs: 70, jumpShare: 0 }
        : { result, jumpShare: null },
    });
    const three = [
      watched('ana', 'ben', { back: came('ok') }),
      watched('ben', 'ana', { back: came('never') }),
      watched('ana', 'cleo', { back: came('short') }),
      watched('ben', 'cleo', { back: came('ok') }),
      watched('cleo', 'ana', { back: came('late') }),
    ];
    const values = measuredOf(rig([three, three], { people: ['ana', 'ben', 'cleo'] }), timeline);
    const after = values.filter((v) => v.metric === 'lipSyncBackMs');
    expect(after.map((v) => v.label)).toEqual(['rate400', 'rate400', 'rate400', 'rate400']);
    // The window did not fit: for Cleo because the server was late, for Ana because the step is short.
    expect(after.map((v) => [v.who, v.value])).toEqual([
      ['ana sees ben', 70], ['ana sees cleo', undefined], ['ben sees ana', null], ['cleo sees ana', null],
    ]);
  });

  test('keeps validity, throttling and wrong persons', () => {
    const stranger = { t: 1, saw: 2, length: 3, confirmed: true, viewer: 'ana', from: 'ben', what: 'picture' as const };
    const made = resultOf(
      rig([clean, shaped, clean], { strangers: [stranger], validity: { valid: false, reasons: [{ kind: 'load', text: 'ana: stalled 300 ms' }] } }),
      timeline,
    );
    expect([made.valid, made.reasons, made.people, made.size, made.loopbackMs]).toEqual([
      false, [{ kind: 'load', text: 'ana: stalled 300 ms' }], 2, '640x360', 45,
    ]);
    expect(made.containers).toEqual({ ana: { cpuSeconds: 30, throttledShare: 0.02 } });
    expect(made.server).toBeNull();
    expect(made.strangers).toEqual([stranger]);
  });

  test('says what the server used of its part, over the run and in its busiest part', () => {
    const served = rig([clean, shaped], { serverCpu: { periods: 100, throttled: 25, usedMs: 27_000, ms: 90_000 }, serverCpus: 2 });
    served.steps[0]!.serverCpu = { periods: 50, throttled: 0, usedMs: 5000, ms: 50_000 };
    served.steps[1]!.serverCpu = { periods: 50, throttled: 25, usedMs: 22_000, ms: 40_000 };
    expect(resultOf(served, timeline).server).toEqual({
      cpuSeconds: 27, throttledShare: 0.25, seconds: 90, share: 0.15, busiest: { label: 'rate400', share: 0.275 },
    });
  });

  test('names the part of the timeline in which the loss could not be checked', () => {
    const lossy = timelineOf(['loss10']);
    const made = rig([clean, clean, clean]);
    const few = { sentPackets: 6, sentBytes: 600, droppedPackets: 4, bypassedPackets: 0 };
    made.steps.forEach(({ mark }, i) => (mark.step = lossy[i]!.step));
    made.steps[1]!.mark.shaped = { up: few, down: { ...few, sentPackets: 900, droppedPackets: 100 } };
    expect(resultOf(made, lossy).lossNotChecked).toEqual([{ label: 'loss10', direction: 'up', packets: 10, lost: 0.4 }]);
  });

  test('says when the server never answered', () => {
    expect(resultOf(rig([], { serverStarted: false }), timeline).serverStarted).toBe(false);
    expect(resultOf(rig([clean]), timeline).serverStarted).toBe(true);
  });

  test('refuses a run whose steps are not those of the timeline', () => {
    const result = rig([clean]);
    result.steps[0]!.mark.step = 'loss10';
    expect(() => measuredOf(result, timeline)).toThrow('step 1 of the run is loss10');
  });

  test('gives the rig the steps and cores, and measures the loopback only until it has it', async () => {
    const asked: RunOptions[] = [];
    const runs = rigRuns(() => {}, async (options) => {
      asked.push(options);
      return rig([clean, shaped, clean]);
    });
    const request = {
      recipe: recipe('livekit'), browser: 'chrome' as const, timeline, cores: '4-7', serverCores: 2, out: '/o', ready: async () => {},
    };
    await runs(request);
    await runs(request);
    expect(asked[0]!.steps).toEqual([{ step: 'clean', seconds: 50 }, { step: 'rate400', seconds: 40 }, { step: 'clean', seconds: 70 }]);
    expect([asked[0]!.cores, asked[0]!.serverCores, asked[0]!.loopback, asked[1]!.loopback?.medianMs]).toEqual(['4-7', 2, undefined, 45]);
  });

  test('reads the log that the run left of its server, and says nothing without one', async () => {
    const jitter = timelineOf(['jitter']);
    const made = rig([clean, clean, clean]);
    made.steps.forEach(({ mark }, i) => Object.assign(mark, { step: jitter[i]!.step, start: Date.UTC(2026, 0, 2, 3), end: Date.UTC(2026, 0, 2, 3, 1) }));
    const out = mkdtempSync(join(tmpdir(), 'connect-test-'));
    const runs = rigRuns(() => {}, async () => made);
    const request = { recipe: recipe('livekit'), browser: 'chrome' as const, timeline: jitter, cores: '0-3', serverCores: 1, out, ready: async () => {} };
    expect((await runs(request)).allocator).toEqual([]);
    mkdirSync(join(out, 'logs'));
    writeFileSync(
      join(out, 'logs', 'server.log'),
      '2026-01-02T03:00:50Z stream allocator: state change {"participant": "ana", "from": "STABLE", "to": "DEFICIENT"}\n',
    );
    expect((await runs(request)).allocator).toEqual([{ label: 'jitter', began: 'STABLE', deficientMs: 10_000, stayed: true }]);
    rmSync(out, { recursive: true });
  });

  test('reads events.ndjson to record whether the server reacted on rate steps', async () => {
    const made = rig([clean, shaped, clean]);
    const start = Date.UTC(2026, 0, 2, 3, 1);
    made.steps.forEach(({ mark }, i) => Object.assign(mark, { start: start + (i - 1) * 40_000, end: start + i * 40_000 }));
    const out = mkdtempSync(join(tmpdir(), 'connect-reaction-'));
    const runs = rigRuns(() => {}, async () => made);
    const request = { recipe: recipe('livekit'), browser: 'chrome' as const, timeline, cores: '0-3', serverCores: 1, out, ready: async () => {} };
    expect((await runs(request)).reaction).toEqual([{ label: 'rate400', viewer: 'ana', from: 'ben', kind: 'no-rows' }]);
    const rows = [
      { k: 'stats', t: start - 1000, who: 'ana', from: 'ben', source: 'camera', dir: 'in', frameHeight: 360, framesDecoded: 10, packets: 20, packetsLost: 0 },
      { k: 'stats', t: start + 3500, who: 'ana', from: 'ben', source: 'camera', dir: 'in', frameHeight: 180, framesDecoded: 20, packets: 40, packetsLost: 2 },
    ];
    writeFileSync(join(out, 'events.ndjson'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
    expect((await runs(request)).reaction).toEqual([
      { label: 'rate400', viewer: 'ana', from: 'ben', kind: 'smaller', afterMs: 3500, heightBefore: 360, lowestHeight: 180 },
    ]);
    rmSync(out, { recursive: true });
  });
});
