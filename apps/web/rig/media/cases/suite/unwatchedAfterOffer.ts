import { expected, NUMBERS } from '../cast.ts';
import { arrives } from '../checks.ts';
import { longGaps } from '../../metrics/gaps.ts';
import { newPictures } from '../../metrics/pictures.ts';
import { showsAt } from '../media.ts';
import { unreadable } from '../signals.ts';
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

const stallOverlap = (
  events: readonly RigEvent[],
  window: { from: number; to: number },
  whoList: readonly string[] = ['ben', 'ana'],
): number => {
  const overlapping = events.filter((e): e is StallEvent =>
    e.k === 'stall' && whoList.includes(e.who) && e.t > window.from && e.t - e.ms < window.to);
  return Math.max(
    ...whoList.map((who) =>
      overlapping
        .filter((e) => e.who === who)
        .reduce((sum, e) => sum + Math.max(0, Math.min(e.t, window.to) - Math.max(e.t - e.ms, window.from)), 0)),
  );
};

export const unwatchedAfterOffer: Case = {
  name: 'unwatched-after-offer',
  says: 'After a new offer and answer, unwatched upper camera layers pause again within 10 s while the watched low layer runs without a break over 1 s.',
  people: ['ana', 'ben'],
  seconds: 65,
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
    let uncoveredGaps: { from: number; to: number }[] = [];
    const noLongBreak: Look = ({ events, start, by }) => {
      watchedStart = start;
      const spans = newPictures(events, camera!)
        .filter(({ saw, t }) => saw === camera!.number && t >= start - BEFORE_MS)
        .map(({ t }) => ({ from: t, to: t }));
      const gaps = longGaps(spans, start, by - DELIVERY_MS, (ms) => ms > MAX_BREAK_MS);
      const uncovered: { from: number; to: number }[] = [];
      for (const gap of gaps) {
        const stalled = stallOverlap(events, gap);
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
    try {
      await stays(WATCHED_RUNS, 'ben', REPAUSE_MS + DELIVERY_MS, noLongBreak);
    } catch (error) {
      if (uncoveredGaps.length === 0) throw error;
      const windowEnd = afterOfferSince + REPAUSE_MS + DELIVERY_MS;
      const left = windowEnd - now();
      if (left > 0) await waitFor(left, () => false);
      const covered = await waitFor(STALL_WAIT_MS, (seen) =>
        noLongBreak({ ...seen, start: watchedStart, by: Math.min(windowEnd, seen.by) }).length === 0);
      // Something failed, so from here on the case ends as failed or, with a stall, as not tested.
      if (!covered || excusedStall === 0) throw error;
    }
    if (excusedStall > 0) {
      const waitSamples = afterOfferSince + REPAUSE_MS + 2500 - now();
      if (waitSamples > 0) await waitFor(waitSamples, () => false);
    }
    let grewBytes = false;
    const pausedAgain: Look = ({ events }) => {
      const problems: string[] = [];
      let grew = 0;
      for (const rid of ['h', 'f'] as const) {
        const samples = events
          .filter((e): e is StatsEvent =>
            e.k === 'stats' && e.who === 'ana' && e.from === 'ana' && e.dir === 'out'
            && e.source === 'camera' && e.rid === rid && typeof e.bytes === 'number' && e.t >= afterOfferSince + REPAUSE_MS)
          .sort((a, b) => a.t - b.t);
        if (samples.length < 2) {
          problems.push(`layer ${rid} has fewer than two stats samples from 10 s on`);
        } else if (samples.at(-1)!.bytes !== samples[0]!.bytes) {
          grew++;
          problems.push(`layer ${rid} was not quiet from 10 s on`);
        }
      }
      grewBytes = grew > 0;
      return problems;
    };
    try {
      await lasts(UPPER_PAUSED_AGAIN, 'ana', HOLD_MS, pausedAgain);
    } catch (error) {
      const since = afterOfferSince + REPAUSE_MS;
      let overlapMs = 0;
      const waited = await waitFor(STALL_WAIT_MS, ({ events, by }) => {
        overlapMs = stallOverlap(events, { from: since, to: by }, ['ana']);
        return overlapMs > MAX_BREAK_MS;
      });
      if (!waited) throw error;
      await waitFor(2500, () => false);
      // Only missing samples are excused. A layer that sent or a message that nobody can read is a fault.
      const onlySamplesMissing = await waitFor(1000, (seen) => {
        pausedAgain(seen);
        return !grewBytes && unreadable(seen.events).length === 0;
      });
      if (!onlySamplesMissing) throw error;
      throw new NotTested(`ana stood still for ${overlapMs} ms`);
    }
    if (excusedStall > 0) throw new NotTested(`the page stood still for ${excusedStall} ms`);
  },
};
