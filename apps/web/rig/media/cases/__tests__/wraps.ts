/** Shared typed wrappers for replacing stage calls in broken-server table tests. */
import type { Commands } from '../../driver/protocol.ts';
import type { RigEvent } from '../../types.ts';
import type { Case, Stage } from '../types.ts';

export const through = (which: Case, wrap: (stage: Stage) => Partial<Stage>): Case => ({
  ...which,
  run: (stage) => which.run({ ...stage, ...wrap(stage) }),
});

export type AnyTell = (who: string, name: string, needs: Record<string, unknown>) => Promise<unknown>;

/** The case with somebody between it and the pages. */
export const tells = (which: Case, instead: (tell: AnyTell, ...asked: Parameters<AnyTell>) => Promise<unknown>): Case =>
  through(which, (stage) => ({ tell: ((...asked) => instead(stage.tell as AnyTell, ...asked)) as AnyTell as Stage['tell'] }));

export type View = Commands['look']['gives'];

/** What this person sees is changed. `nth` counts the looks from 1. */
export const looks = (which: Case, person: string, change: (view: View, nth: number) => View): Case => {
  let nth = 0;
  return tells(which, async (tell, who, name, needs) => {
    const out = await tell(who, name, needs);
    return who === person && name === 'look' ? change(out as View, ++nth) : out;
  });
};

export const patchParticipants = (
  e: RigEvent,
  who: string,
  eventName: 'signal.update' | 'signal.join',
  fn: (list: Record<string, unknown>[]) => Record<string, unknown>[],
): RigEvent => {
  if (e.k !== 'state' || e.who !== who || e.name !== eventName) return e;
  if (eventName === 'signal.update') {
    return { ...e, detail: { ...e.detail, participants: fn((e.detail?.participants ?? []) as Record<string, unknown>[]) } };
  }
  return { ...e, detail: { ...e.detail, otherParticipants: fn((e.detail?.otherParticipants ?? []) as Record<string, unknown>[]) } };
};
