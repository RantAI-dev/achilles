/** Turns what one run of the rig gives into the numbers the comparison judges. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LipSync } from '../metrics/lipsync.ts';
import { uncheckedLoss } from '../metrics/validity.ts';
import { LIMITS, type Metric } from '../metrics/verdict.ts';
import { readEvents } from '../run/events.ts';
import type { Loopback, RunResult as RigResult, WatchedStep } from '../run/result.ts';
import { runOnce } from '../run/run.ts';
import type { CpuUse } from '../stack/stack.ts';
import type { RigEvent } from '../types.ts';
import { allocatorSteps } from './allocatorSteps.ts';
import { lineReactions } from './lineReaction.ts';
import type { ContainerUse, Measured, RunOne, RunResult, ServerUse } from './oneRun.ts';
import { soundsOf } from './pausedSound.ts';
import type { TimelinePart } from './timeline.ts';

type Value = number | null | undefined;

function lipValue(sync: LipSync | null | undefined): Value {
  if (!sync) return undefined;
  if (sync.result === 'ok') return sync.medianMs;
  // A clock that jumped, or a step that is too short for the window, says nothing about the server.
  return sync.result === 'clock' || sync.result === 'short' ? undefined : null;
}

/** Null when the viewer's sound device paused too often to say anything. */
const steady = (sound: WatchedStep['sound']) => (sound?.unsteady ? null : sound);

function read(metric: Metric, seen: WatchedStep, failed: boolean): Value {
  const recovery = (r: { ms: number; never: boolean } | null | undefined): Value =>
    r ? (r.never ? null : r.ms) : undefined;
  switch (metric) {
    case 'frozenMs':
      return seen.picture.frozenMs;
    case 'filledPercent':
      // A browser without the fields says nothing about the server.
      if (seen.filledIn.percent !== null) return seen.filledIn.percent;
      return seen.filledIn.reason === 'no-fields' ? undefined : null;
    case 'goneMs':
      // No melody to compare with: after a failed run the sender never got to publish.
      return seen.sound ? steady(seen.sound)?.goneMs : failed ? null : undefined;
    case 'stretchedMs':
      return steady(seen.sound)?.stretchedMs;
    case 'lipSyncMs':
      return lipValue(seen.lipSync);
    case 'lipSyncBackMs':
      return lipValue(seen.back?.lipSync);
    case 'backToTopMs':
      return recovery(seen.back?.toTop);
    case 'backToPictureMs':
      return recovery(seen.back?.toPicture);
    case 'backToSoundMs':
      return recovery(seen.back?.toSound);
  }
}

const trackName = (viewer: string, from: string) => `${viewer} sees ${from}`;

/**
 * Every track that should have been watched has a value for every judged metric of every part, so
 * that what a server did not deliver is "never" and can not drop out of the table. Stretched sound is
 * also shown on the steps that do not judge it.
 */
export function measuredOf(result: RigResult, timeline: readonly TimelinePart[]): Measured[] {
  const tracks = result.people.flatMap((viewer) =>
    result.people.filter((from) => from !== viewer).map((from) => ({ viewer, from })),
  );
  return timeline.flatMap((part, index) => {
    const step = result.steps[index];
    if (step && step.mark.step !== part.step) {
      throw new Error(`step ${index + 1} of the run is ${step.mark.step}, the timeline says ${part.step}`);
    }
    return tracks.flatMap(({ viewer, from }) => {
      const seen = step?.watched.find((w) => w.viewer === viewer && w.from === from);
      const slowLink = viewer === result.shaped || from === result.shaped;
      // Only a stream on the slow link has lip sync to come back to.
      const judged = (Object.keys(LIMITS[part.step]) as Metric[]).filter((m) => slowLink || m !== 'lipSyncBackMs');
      const metrics = new Set<Metric>([...judged, 'stretchedMs']);
      return [...metrics].map((metric): Measured => ({
        label: part.label,
        who: trackName(viewer, from),
        metric,
        slowLink,
        // A step the run did not reach, or a track it has no row for, gave nothing.
        value: seen ? read(metric, seen, result.failed !== null) : null,
      }));
    });
  });
}

const useOf = ({ periods, throttled, usedMs }: CpuUse): ContainerUse => ({
  cpuSeconds: usedMs / 1000,
  throttledShare: periods ? throttled / periods : 0,
});

function serverUseOf(result: RigResult, timeline: readonly TimelinePart[]): ServerUse | null {
  if (!result.serverCpu) return null;
  const share = ({ usedMs, ms }: { usedMs: number; ms: number }) => (ms > 0 ? usedMs / (ms * result.serverCpus) : 0);
  const whole = share(result.serverCpu);
  const parts = result.steps.flatMap(({ serverCpu }, i) => (serverCpu ? [{ label: timeline[i]!.label, share: share(serverCpu) }] : []));
  const busiest = parts.reduce((most, part) => (part.share > most.share ? part : most), { label: 'the whole run', share: whole });
  return { ...useOf(result.serverCpu), seconds: result.serverCpu.ms / 1000, share: whole, busiest };
}

export function resultOf(
  result: RigResult,
  timeline: readonly TimelinePart[],
  serverLog: string | null = null,
  events: readonly RigEvent[] = [],
): RunResult {
  const containers = Object.fromEntries(Object.entries(result.cpu).map(([name, use]) => [name, useOf(use)]));
  const senders = result.people.filter((person) => person !== result.shaped);
  const marks = result.steps.map(({ mark }) => mark);
  return {
    valid: result.validity.valid,
    reasons: result.validity.reasons,
    values: measuredOf(result, timeline),
    people: result.people.length,
    size: result.size === 'small' ? '640x360' : '1280x720',
    containers,
    server: serverUseOf(result, timeline),
    strangers: result.strangers,
    versions: result.versions,
    failed: result.failed,
    sound: soundsOf(result, timeline),
    allocator: allocatorSteps(serverLog, result.shaped, marks, timeline),
    reaction: lineReactions(events, result.shaped, senders, marks, timeline),
    lossNotChecked: uncheckedLoss(marks).map(({ step, ...loss }) => ({ label: timeline[step]!.label, ...loss })),
    serverStarted: result.serverStarted,
    loopbackMs: result.loopback?.medianMs ?? null,
  };
}

/** A run that left no log of its server says nothing about it. */
function serverLogIn(out: string): string | null {
  const path = join(out, 'logs', 'server.log');
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

/** The real runs of one session. The first lip sync offset of the browser is used for all later runs. */
export function rigRuns(say: (line: string) => void, run: typeof runOnce = runOnce): RunOne {
  let loopback: Loopback | undefined;
  return async ({ recipe, browser, timeline, cores, serverCores, out, ready }) => {
    const result = await run({
      recipe, browser, out, cores, serverCores, ready, loopback,
      steps: timeline.map(({ step, seconds }) => ({ step, seconds })),
      say: (line) => say(`${recipe.name} on ${cores}: ${line}`),
    });
    if (result.loopback && result.loopback.medianMs !== null) loopback ??= result.loopback;
    return resultOf(result, timeline, serverLogIn(out), readEvents(out));
  };
}
