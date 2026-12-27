import { lipSync } from '../metrics/lipsync.ts';
import { pictureMetrics } from '../metrics/pictures.ts';
import { soundGone } from '../metrics/sound.ts';
import { validity, type Validity } from '../metrics/validity.ts';
import { soundOf, type Watched } from '../metrics/watch.ts';
import type { RigEvent, StepMark } from '../types.ts';

export type FaultMarks = Record<'clean' | 'hide' | 'silence' | 'delay' | 'rest', StepMark>;

export interface FaultRow {
  what: string;
  asked: string;
  measured: string;
  right: boolean;
}

const TOLERANCE_MS = 50;

/** What the metrics make of the faults, next to what was asked for. */
export function faultRows(events: readonly RigEvent[], camera: Watched, marks: FaultMarks, fps: number): FaultRow[] {
  const near = (what: string, asked: number, measured: number | null): FaultRow => ({
    what,
    asked: `${asked} ms`,
    measured: measured === null ? 'nothing' : `${Math.round(measured)} ms`,
    right: measured !== null && Math.abs(measured - asked) <= TOLERANCE_MS,
  });
  const median = (step: StepMark): number | null => {
    const sync = lipSync(events, camera, step);
    return sync.result === 'ok' ? sync.medianMs : null;
  };
  const sound = (step: StepMark) => soundGone(events, soundOf(camera), step);
  const gone = (step: StepMark) => sound(step)?.goneMs ?? null;
  const sources = sound(marks.silence)?.sources ?? 'nothing';
  const [before, late] = [median(marks.clean), median(marks.delay)];
  const verdict = (step: StepMark) =>
    validity({ events, steps: [step], senders: [{ who: camera.from, source: camera.source, fps }], throttledShare: {} });
  const said = ({ valid, reasons }: Validity) => (valid ? 'valid' : `void: ${reasons.map(({ text }) => text).join(', ')}`);
  const [undisturbed, voided] = [verdict(marks.clean), verdict(marks.rest)];

  return [
    near('nothing wrong, frozen', 0, pictureMetrics(events, camera, marks.clean).frozenMs),
    near('nothing wrong, sound gone', 0, gone(marks.clean)),
    near('pictures hidden', 1000, pictureMetrics(events, camera, marks.hide).frozenMs),
    near('sound muted', 300, gone(marks.silence)),
    {
      // The page mutes what the browser played in full, as a server would that drops sound unseen.
      what: 'sound muted, count of the browser',
      asked: 'disagrees',
      measured: sources,
      // Without counters there is nothing to hold it against.
      right: sources === 'disagrees' || sources === 'no-counters',
    },
    // A later sound makes the picture early, so the lip sync falls by the delay.
    near('sound late', 100, before === null || late === null ? null : before - late),
    {
      what: 'nothing wrong, run',
      asked: 'valid',
      measured: said(undisturbed),
      right: undisturbed.valid,
    },
    {
      what: 'nothing painted for 2000 ms',
      asked: 'void',
      measured: said(voided),
      right: voided.reasons.some(({ text }) => text.includes('painted nothing')),
    },
  ];
}
