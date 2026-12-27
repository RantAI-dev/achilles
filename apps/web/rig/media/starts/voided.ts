/** Whether one start may be thrown away: only for faults of the instrument. A server can bring about those of the kind `load`. */
import { validity, type Reason } from '../metrics/validity.ts';
import { SIZES } from '../page/sizes.ts';
import type { RigEvent, Source } from '../types.ts';
import type { Start, What } from './records.ts';
import { SHARER, THIRD } from './stage.ts';

/** A sender paints at once when told to share. Later than this, its page was slow. */
const LATE_PAINT_MS = 500;

export function voidReasons(events: readonly RigEvent[], start: Start, what: What): Reason[] {
  const { asked, end, throttled } = start;
  const reasons: Reason[] = [];
  let from = asked;
  const painting: { who: string; source: Source; fps: number }[] =
    what === 'share'
      ? [{ who: SHARER, source: 'screen_share', fps: SIZES.screen.fps }]
      : [SHARER, THIRD].map((who) => ({ who, source: 'camera' as const, fps: SIZES.small.fps }));
  if (what === 'share') {
    const first = events.find((e) => e.k === 'painted' && e.who === SHARER && e.source === 'screen_share' && e.t >= asked && e.t <= end);
    if (first) {
      from = first.t;
      if (first.t - asked > LATE_PAINT_MS) {
        reasons.push({ kind: 'load', text: `${SHARER} began to paint ${Math.round(first.t - asked)} ms after the command` });
      }
    }
  }
  const step = { step: 'clean', start: from, end } as const;
  return [...reasons, ...validity({ events, steps: [step], senders: painting, throttledShare: throttled }).reasons];
}
