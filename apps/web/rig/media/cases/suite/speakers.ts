import { states } from '../checks.ts';
import type { Case, Look } from '../types.ts';

const TALKS = 'ana begins to speak';
const NAMED = 'ana is named as a speaker';
const PEOPLE = ['ana', 'ben', 'cleo'] as const;
/** Long enough for a server that heard the first moment of a microphone and forgets it again. */
const FORGOTTEN_MS = 4000;

/** Who speaks, by the last report each person got. Everyone hears of it, she herself too. */
const speaks = (wanted: boolean): Look => ({ events }) =>
  PEOPLE.flatMap((who) => {
    const people = (states(events, who, 'activeSpeakers').at(-1)?.detail?.people ?? []) as string[];
    return people.includes('ana') === wanted && people.every((name) => name === 'ana') ? [] : [`${who} has ${people.join(', ') || 'nobody'} as a speaker`];
  });

export const speakers: Case = {
  name: 'speakers',
  says: 'Who speaks is named within a second, and not any more two seconds after the last sound.',
  people: PEOPLE,
  seconds: 16,
  broken: { what: 'ana says nothing', fails: NAMED, step: TALKS, instead: () => Promise.resolve() },
  async run({ step, enter, until, stays, tell, waitFor }) {
    await step('three people join, ana and ben with a microphone that is on and silent', async () => {
      await enter(PEOPLE, []);
      for (const [who, person] of [['ana', 1], ['ben', 2]] as const) {
        await tell(who, 'publish', { source: 'microphone', person });
        await tell(who, 'talk', { on: false });
      }
    });
    await step('both stay silent', () => waitFor(FORGOTTEN_MS, () => false).then(() => {}));
    await stays('nobody is a speaker', 'ben', 2000, speaks(false));
    await step(TALKS, () => tell('ana', 'talk', { on: true }).then(() => {}));
    await until(NAMED, 'ben', 1000, speaks(true));
    await step('ana goes on', () => Promise.resolve());
    await stays('she stays named while she speaks', 'ben', 3000, speaks(true));
    await step('ana is silent again', () => tell('ana', 'talk', { on: false }).then(() => {}));
    await until('nobody is a speaker any more', 'ben', 2000, speaks(false));
  },
};
