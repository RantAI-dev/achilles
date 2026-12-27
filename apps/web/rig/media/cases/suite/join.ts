import { told } from '../checks.ts';
import type { Case } from '../types.ts';

/** Long enough for a server that collects the less urgent news of a room, as of somebody who sends nothing, before it sends them. */
const BATCH_MS = 4000;
const TOLD = 'ana is told that ben came';

export const join: Case = {
  name: 'join',
  says: 'Who joins finds the people who are there, and they are told.',
  people: ['ana', 'ben'],
  seconds: 5,
  broken: {
    what: 'the news of who came is dropped',
    fails: TOLD,
    event: (e) => (e.k === 'state' && e.name === 'participantConnected' ? null : e),
  },
  async run({ step, enter, until, asks, tell, host }) {
    await step('ana joins', () => enter(['ana'], []));
    await step('ben joins', () => enter(['ben'], []));
    await until(TOLD, 'ana', BATCH_MS, told('ana', 'participantConnected', { person: 'ben' }));
    await asks('both have the same list as the server', 'ben', 2000, async () => {
      const [ana, ben, listed] = await Promise.all([tell('ana', 'look', {}), tell('ben', 'look', {}), host.people()]);
      const sids = (people: readonly { identity: string; sid: string }[]) => people.map((p) => `${p.identity} ${p.sid}`).sort().join(', ');
      const server = sids(listed);
      return [['ana', ana] as const, ['ben', ben] as const].flatMap(([who, room]) => {
        const has = sids([room.me, ...room.others]);
        return has === server && listed.length === 2 ? [] : [`${who} has ${has}, the server ${server}`];
      });
    });
  },
};
