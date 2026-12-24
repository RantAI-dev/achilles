import type { PictureSize } from '../driver/protocol.ts';
import { lipSync, lipSyncAfterJoin, lipSyncBack } from '../metrics/lipsync.ts';
import { backToPicture, backToTop, pictureMetrics } from '../metrics/pictures.ts';
import { backToSound, filledIn, soundGone } from '../metrics/sound.ts';
import { isRateStep } from '../metrics/verdict.ts';
import { inboundOf, soundOf, type Watched } from '../metrics/watch.ts';
import { melodiesOfOthers, picturesOfOthers, wrongMelody, wrongPictures } from '../metrics/wrongPerson.ts';
import { SIZES } from '../page/sizes.ts';
import type { RigEvent, StepMark } from '../types.ts';
import type { Stranger, WatchedStep } from './result.ts';

/** Growth of the browser's own count of frozen time. A counter that fell belongs to a new receiver. */
export function browserFrozen(events: readonly RigEvent[], camera: Watched, step: StepMark): number | null {
  const values = inboundOf(events, camera)
    .filter(({ t }) => t >= step.start - 1000 && t <= step.end + 1000)
    .flatMap(({ totalFreezesDuration }) => (totalFreezesDuration === undefined ? [] : [totalFreezesDuration]));
  if (values.length < 2) return null;
  let grown = 0;
  for (let i = 1; i < values.length; i++) grown += values[i]! - (values[i]! < values[i - 1]! ? 0 : values[i - 1]!);
  return grown * 1000;
}

/** The events that say something about one camera and the sound that belongs to it. */
function about(events: readonly RigEvent[], camera: Watched): RigEvent[] {
  const { viewer, from } = camera;
  return events.filter((e) => {
    if (e.k === 'picture' || e.k === 'tone' || e.k === 'asked') return e.viewer === viewer && e.from === from;
    if (e.k === 'stats') return e.who === viewer && e.from === from;
    // The melodies of everybody, with their clocks, are what a wrong person is recognised by.
    return e.k === 'clock' || e.k === 'melody-start';
  });
}

/**
 * Every reading of another person on one camera and its sound. Unlike the numbers of a step it covers
 * the whole run: a wrong person during the join or between two steps is one too.
 */
export function strangersOn(all: readonly RigEvent[], camera: Watched): Stranger[] {
  const events = about(all, camera);
  const { viewer, from } = camera;
  return [
    ...(picturesOfOthers(events, camera) ?? []).map((one) => ({ ...one, viewer, from, what: 'picture' as const })),
    ...(melodiesOfOthers(events, soundOf(camera)) ?? []).map((one) => ({ ...one, viewer, from, what: 'sound' as const })),
  ];
}

/** The numbers of one camera in every step. */
export function measure(all: readonly RigEvent[], camera: Watched, steps: readonly StepMark[], size: PictureSize): WatchedStep[] {
  const events = about(all, camera);
  const sound = soundOf(camera);
  const pictures = wrongPictures(events, camera);
  const melody = wrongMelody(events, sound);
  return steps.map((step, i) => {
    const inside = ({ t }: { t: number }) => t >= step.start && t < step.end;
    const next = steps[i + 1];
    const after = step.step !== 'clean' && next?.step === 'clean' ? next : null;
    const asked = events.flatMap((e) => (e.k === 'asked' && e.source === camera.source && e.visible && inside(e) ? [e.height] : []));
    const toTop = after && backToTop(events, camera, after, SIZES[size].height);
    return {
      viewer: camera.viewer,
      from: camera.from,
      picture: pictureMetrics(events, camera, step),
      browserFrozenMs: browserFrozen(events, camera, step),
      sound: soundGone(events, sound, step),
      filledIn: filledIn(events, sound, step),
      lipSync: (i === 0 && step.step === 'clean' ? lipSyncAfterJoin : lipSync)(events, camera, step),
      back: after && {
        toTop: toTop!,
        toPicture: backToPicture(events, camera, after),
        toSound: backToSound(events, sound, after),
        lipSync: isRateStep(step.step) ? lipSyncBack(events, camera, after, toTop!) : null,
      },
      wrongPictures: pictures && pictures.filter(inside),
      wrongMelody: melody && melody.filter(inside),
      askedHeight: asked.length > 0 ? Math.max(...asked) : null,
    };
  });
}
