import { symbolAt } from '../../signal/melody.ts';
import type { RigEvent } from '../../types.ts';

/** ana's melody, her clock, and what each viewer heard of it from `from` to `to` after `at`, 180 ms late. */
export function anaHeard(at: number, from: number, to: number, viewers = ['ben', 'cleo']): RigEvent[] {
  const melodyAt = at - 4000;
  const events: RigEvent[] = [{ k: 'melody-start', t: melodyAt, who: 'ana', source: 'microphone', person: 1, ctx: 0 }];
  for (let t = melodyAt; t <= at + to + 2000; t += 1000) events.push({ k: 'clock', t, who: 'ana', ctx: (t - melodyAt) / 1000 });
  const symbols = Array.from({ length: (to - from) / 10 }, (_, i) => symbolAt(1, Math.floor((at + from + i * 10 + 5 - 180 - melodyAt) / 60)));
  return [...events, ...viewers.map((viewer): RigEvent => ({ k: 'tone', t: at + from, viewer, from: 'ana', source: 'microphone', hop: 10, symbols }))];
}
