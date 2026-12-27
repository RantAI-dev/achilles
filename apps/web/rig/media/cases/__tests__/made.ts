import type { Stack } from '../../stack/stack.ts';
import type { RigEvent, StateEvent } from '../../types.ts';
import type { Clock } from '../stage.ts';
import type { Case } from '../types.ts';

export const state = (t: number, who: string, name: string, detail?: Record<string, unknown>): StateEvent => ({ k: 'state', t, who, name, detail });

/** Painted 50 ms before it is shown. A strip holds the low 24 bits of that time. */
export const picture = (t: number, saw: number | null): RigEvent =>
  ({ k: 'picture', t, viewer: 'ben', from: 'ana', source: 'camera', width: 640, height: 360, stamp: (t - 50) % 2 ** 24, saw });

export const caseOf = (more: Partial<Case> = {}): Case =>
  ({ name: 'made-up', says: '', people: ['ana', 'ben'], seconds: 10, broken: { what: '', fails: '' }, run: () => Promise.resolve(), ...more });

/** A clock that only moves when somebody waits, and events that are told `late` ms after they happened. */
export function madeUpRoom(events: RigEvent[], late = 0) {
  let now = 1000;
  let given = 0;
  const calls: string[] = [];
  const clock: Clock = { now: () => now, pause: (ms) => Promise.resolve(void (now += ms)) };
  const stack = {
    pause: clock.pause,
    tell: (who: string, name: string) => Promise.resolve(void calls.push(`${who} ${name}`)),
    join: (who: string) => Promise.resolve(void calls.push(`${who} join`)),
    pageOf: () => Promise.resolve(),
    begin: (step: string) => {
      calls.push(`begin ${step}`);
      return Promise.resolve(() => Promise.resolve(void calls.push(`end ${step}`)));
    },
  } as unknown as Stack;
  const lines = () => {
    const next = events.slice(given).filter((e) => e.t + late <= now);
    given += next.length;
    return next.map((e) => JSON.stringify(e));
  };
  return { clock, stack, calls, lines };
}
