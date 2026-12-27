import type { StepMark } from '../../types.ts';
import { eachOther } from '../cast.ts';
import { arrives, states } from '../checks.ts';
import { timed } from '../media.ts';
import type { Case, Look } from '../types.ts';

const PEOPLE = ['ana', 'ben'] as const;
const LOSS = 'a tenth of the packets of ana is lost';
const FALLS = 'the quality of ana falls, for her and for ben';
/** Long enough for a server that judges now and then, by what it saw in a longer time. */
const JUDGED_MS = 30_000;
const RANKS = ['unknown', 'lost', 'poor', 'good', 'excellent'];

const isOfAna = (wanted: string, fits: (rank: number, who: string) => boolean): Look => ({ events }) =>
  PEOPLE.flatMap((who) => {
    const last = states(events, who, 'quality').filter((e) => e.detail?.person === 'ana').at(-1)?.detail?.quality;
    return fits(RANKS.indexOf(String(last)), who) ? [] : [`${who} has "${last ?? 'nothing'}" for ana, not ${wanted}`];
  });
const BEST = RANKS.indexOf('excellent');

export const quality: Case = {
  name: 'connection-quality',
  says: 'When ana loses packets everyone is told that her connection is worse, and again when it is good.',
  people: PEOPLE,
  seconds: 45,
  broken: { what: 'no packet is lost', fails: FALLS, step: LOSS, instead: () => Promise.resolve() },
  async run({ step, enter, until, begin, note }) {
    await step('ana and ben join and send', () => enter(PEOPLE));
    await until('both see and hear each other', 'ana', 5000, arrives(eachOther(PEOPLE)));
    // Ben came later. As long as nothing is wrong with ana, a server need not tell him anything.
    await until('ana has the best quality', 'ana', JUDGED_MS, isOfAna('excellent', (rank, who) => rank === BEST || (who === 'ben' && rank < 0)));
    let end: () => Promise<StepMark | void> = () => Promise.resolve();
    await step(LOSS, async () => void (end = await begin('loss10')));
    await until(FALLS, 'ana', JUDGED_MS, timed(note, 'fell', isOfAna('less than excellent', (rank) => rank > 0 && rank < BEST)));
    await step('nothing is lost any more', () => end());
    await until('the quality of ana rises again, for her and for ben', 'ana', JUDGED_MS, timed(note, 'rose', isOfAna('excellent', (rank) => rank === BEST)));
  },
};
