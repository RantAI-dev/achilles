import { expected, NUMBERS } from '../cast.ts';
import { arrives } from '../checks.ts';
import { longGaps } from '../../metrics/gaps.ts';
import { newPictures } from '../../metrics/pictures.ts';
import { showsAt } from '../media.ts';
import { CheckFailed, lastEvents } from '../stage.ts';
import type { RigEvent, StallEvent, StatsEvent } from '../../types.ts';
import { NotTested, type Case, type Look } from '../types.ts';

const LOW_WIDTH = 320;
const LOW_HEIGHT = 180;
const FULL_WIDTH = 1280;
const FULL_HEIGHT = 720;
const ARRIVE_MS = 5000;
const BASELINE_PAUSE_MS = 15_000;
/** Unwatched layers must pause again within 10 s after the new offer/answer. */
const REPAUSE_MS = 10_000;
const HOLD_MS = 2000;
const MAX_BREAK_MS = 1000;
const STALL_WAIT_MS = 5000;
const DELIVERY_MS = 1500;
const BEFORE_MS = 2000;

const SETUP = 'ana publishes a three-layer camera, ben watches only the low layer';
const NEW_OFFER = 'ana publishes her microphone, causing a new offer and answer';
const UPPER_PAUSED_AGAIN = 'within 10 s after the new offer, unwatched upper layers are paused again';
const WATCHED_RUNS = 'the watched low layer runs without a break over 1 s';

const [camera] = expected('ben', 'ana', ['camera']);

/** Outbound RTP byte deltas per rid from samples at or after `since`. */
export function layerDeltas(events: readonly RigEvent[], who: string, since: number): Map<string, number> {
  const byRid = new Map<string, StatsEvent[]>();
  for (const e of events) {
    if (e.k !== 'stats' || e.who !== who || e.from !== who || e.source !== 'camera' || e.dir !== 'out') continue;
    if (e.t < since || typeof e.rid !== 'string' || typeof e.bytes !== 'number') continue;
    const list = byRid.get(e.rid) ?? [];
    list.push(e);
    byRid.set(e.rid, list);
  }
  const deltas = new Map<string, number>();
  for (const [rid, list] of byRid) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => a.t - b.t);
    deltas.set(rid, sorted.at(-1)!.bytes! - sorted.at(-2)!.bytes!);
  }
  return deltas;
}

const upperPaused = (since: () => number): Look => ({ events }) => {
  const deltas = layerDeltas(events, 'ana', since());
  const problems: string[] = [];
  for (const rid of ['h', 'f'] as const) {
    const delta = deltas.get(rid);
    if (delta === undefined) problems.push(`layer ${rid} has fewer than two stats samples`);
    else if (delta > 0) problems.push(`layer ${rid} still sent ${delta} bytes`);
  }
  return problems;
};

const lowSending = (since: () => number): Look => ({ events }) => {
  const delta = layerDeltas(events, 'ana', since()).get('q');
  return delta !== undefined && delta > 0 ? [] : ['layer q sent no bytes'];
};

const stallForGap = (events: readonly RigEvent[], gap: { from: number; to: number }): number => {
  const overlapping = events.filter((e): e is StallEvent =>
    e.k === 'stall' && (e.who === 'ben' || e.who === 'ana') && e.t > gap.from && e.t - e.ms < gap.to);
  return Math.max(
    ...(['ben', 'ana'] as const).map((who) =>
      overlapping
        .filter((e) => e.who === who)
        .reduce((sum, e) => sum + Math.max(0, Math.min(e.t, gap.to) - Math.max(e.t - e.ms, gap.from)), 0)),
  );
};

export const unwatchedAfterOffer: Case = {
  name: 'unwatched-after-offer',
  says: 'After a new offer and answer, unwatched upper camera layers pause again within 10 s while the watched low layer runs without a break over 1 s.',
  people: ['ana', 'ben'],
  seconds: 60,
  broken: {
    what: 'ben asks for the high layer during the new offer so upper layers stay active',
    fails: UPPER_PAUSED_AGAIN,
    step: NEW_OFFER,
    async instead({ tell }) {
      await tell('ana', 'publish', { source: 'microphone', person: NUMBERS.ana });
      await tell('ben', 'subscribe', {
        from: 'ana',
        source: 'camera',
        on: true,
        settings: { width: FULL_WIDTH, height: FULL_HEIGHT, quality: 'HIGH' },
      });
    },
  },
  async run({ step, join, tell, until, stays, lasts, asks, waitFor, now, room }) {
    let baselineSince = 0;
    let afterOfferSince = 0;

    await step(SETUP, async () => {
      await join('ana', { room });
      await tell('ana', 'publish', { source: 'camera', person: NUMBERS.ana, size: 'product' });
      await join('ben', { room }, { autoSubscribe: false, adaptiveStream: false });
      await tell('ben', 'subscribe', {
        from: 'ana',
        source: 'camera',
        on: true,
        settings: { width: LOW_WIDTH, height: LOW_HEIGHT, quality: 'LOW' },
      });
      baselineSince = now();
    });
    await until('ben receives ana camera', 'ben', ARRIVE_MS, arrives([camera!]));
    await until('ben receives ana camera at 180 lines', 'ben', ARRIVE_MS, showsAt(camera!, LOW_HEIGHT));

    const baselineReady = await waitFor(
      BASELINE_PAUSE_MS,
      (seen) => upperPaused(() => baselineSince)(seen).length === 0 && lowSending(() => baselineSince)(seen).length === 0,
    );
    if (!baselineReady) {
      throw new NotTested('upper camera layers never paused while layer q was sending before the new offer');
    }

    await step(NEW_OFFER, async () => {
      await tell('ana', 'publish', { source: 'microphone', person: NUMBERS.ana });
      afterOfferSince = now();
    });
    await asks('ana publishes microphone after the new offer', 'ana', ARRIVE_MS, async () => {
      const hasMic = (await tell('ana', 'look', {})).me.tracks.some((t) => t.source === 'microphone');
      return hasMic ? [] : ['ana does not list microphone track'];
    });

    let excusedStall = 0;
    let watchedStart = 0;
    let lastEventsSeen: readonly RigEvent[] = [];
    let uncoveredGaps: { from: number; to: number }[] = [];
    const noLongBreak: Look = ({ events, start, by }) => {
      watchedStart = start;
      lastEventsSeen = events;
      const spans = newPictures(events, camera!)
        .filter(({ saw, t }) => saw === camera!.number && t >= start - BEFORE_MS)
        .map(({ t }) => ({ from: t, to: t }));
      const gaps = longGaps(spans, start, by - DELIVERY_MS, (ms) => ms > MAX_BREAK_MS);
      const uncovered: { from: number; to: number }[] = [];
      for (const gap of gaps) {
        const stalled = stallForGap(events, gap);
        if (stalled > MAX_BREAK_MS) {
          excusedStall = Math.max(excusedStall, stalled);
        } else {
          uncovered.push(gap);
        }
      }
      uncoveredGaps = uncovered;
      return uncovered.map(({ from: gFrom, to: gTo }) =>
        `watched low layer paused for ${((gTo - gFrom) / 1000).toFixed(2)} s`);
    };
    const waitForStalls = async (gaps: { from: number; to: number }[]): Promise<number> => {
      let coveredMs = 0;
      const waited = await waitFor(STALL_WAIT_MS, ({ events }) => {
        const perGap = gaps.map((gap) => stallForGap(events, gap));
        if (perGap.every((ms) => ms > MAX_BREAK_MS)) {
          coveredMs = Math.max(...perGap);
          return true;
        }
        return false;
      });
      return waited ? coveredMs : 0;
    };
    try {
      await stays(WATCHED_RUNS, 'ben', REPAUSE_MS + DELIVERY_MS, noLongBreak);
    } catch (error) {
      if (uncoveredGaps.length === 0) throw error;
      const coveredMs = await waitForStalls(uncoveredGaps);
      if (!coveredMs) throw error;
      excusedStall = Math.max(excusedStall, coveredMs);

      const windowEnd = watchedStart + REPAUSE_MS + DELIVERY_MS;
      const left = windowEnd - now();
      if (left > 0) await waitFor(left, () => false);
      const recheck = await waitFor(1, (seen) =>
        noLongBreak({ ...seen, start: watchedStart, by: Math.min(windowEnd, seen.by) }).length === 0);
      if (!recheck) {
        const secondCovered = await waitForStalls(uncoveredGaps);
        if (!secondCovered) {
          const came = uncoveredGaps.map(({ from: gFrom, to: gTo }) =>
            `watched low layer paused for ${((gTo - gFrom) / 1000).toFixed(2)} s`);
          throw new CheckFailed({
            step: NEW_OFFER,
            check: WATCHED_RUNS,
            who: 'ben',
            withinMs: REPAUSE_MS + DELIVERY_MS,
            came,
            afterMs: now() - watchedStart,
            last: lastEvents(lastEventsSeen, 'ben', watchedStart),
          });
        }
        excusedStall = Math.max(excusedStall, secondCovered);
      }
    }
    if (excusedStall > 0) {
      const waitSamples = afterOfferSince + REPAUSE_MS + 2500 - now();
      if (waitSamples > 0) await waitFor(waitSamples, () => false);
    }
    const pausedAgain: Look = ({ events }) => (['h', 'f'] as const).flatMap((rid) => {
      const samples = events
        .filter((e): e is StatsEvent =>
          e.k === 'stats' && e.who === 'ana' && e.from === 'ana' && e.dir === 'out'
          && e.source === 'camera' && e.rid === rid && typeof e.bytes === 'number' && e.t >= afterOfferSince + REPAUSE_MS)
        .sort((a, b) => a.t - b.t);
      return samples.length >= 2 && samples.at(-1)!.bytes === samples[0]!.bytes
        ? []
        : [`layer ${rid} was not quiet from 10 s on`];
    });
    await lasts(UPPER_PAUSED_AGAIN, 'ana', HOLD_MS, pausedAgain);
    if (excusedStall > 0) throw new NotTested(`the page stood still for ${excusedStall} ms`);
  },
};
