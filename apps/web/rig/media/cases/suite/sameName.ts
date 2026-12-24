import { expected, NUMBERS } from '../cast.ts';
import { arrives, notTold, report } from '../checks.ts';
import type { Case } from '../types.ts';

const SECOND = 'ana joins once more from another page';
const TOLD = 'the older session is told that another one took its place';

/** The page of dan plays the second session, with his number: so it shows which of the two is seen. */
export const sameName: Case = {
  name: 'second-session',
  says: 'When ana joins from a second page the newer session stays, and the older one is told why it ends.',
  people: ['ana', 'ben', 'dan'],
  seconds: 15,
  broken: {
    what: 'the second page joins under a name of its own',
    fails: TOLD,
    step: SECOND,
    instead: ({ enter }) => enter(['dan']),
  },
  async run({ step, enter, until, stays, asks, join, tell, room }) {
    await step('ana joins and sends, ben watches', async () => {
      await Promise.all([enter(['ana']), enter(['ben'], [])]);
    });
    await until('ben sees and hears the first session', 'ben', 5000, arrives(expected('ben', 'ana')));
    const old = (await tell('ana', 'look', {})).me.sid;
    await step(SECOND, async () => {
      await join('dan', { room }, undefined, 'ana');
      for (const source of ['camera', 'microphone'] as const) await tell('dan', 'publish', { source, person: NUMBERS.dan });
    });
    await until(TOLD, 'ana', 2000, (seen) =>
      (report(seen, 'ana', 'disconnected', { reason: 'DUPLICATE_IDENTITY' }) ? [] : ['ana got no "disconnected" with DUPLICATE_IDENTITY']));
    await asks('ben has ana once, with the sid of the newer session', 'ben', 3000, async () => {
      const [newer, ben] = await Promise.all([tell('dan', 'look', {}), tell('ben', 'look', {})]);
      const has = ben.others.map(({ identity, sid }) => `${identity} ${sid}`).join(', ');
      return has === `ana ${newer.me.sid}` && newer.me.sid !== old ? [] : [`ben has ${has}, the newer session is ${newer.me.sid}, the older was ${old}`];
    });
    await until('ben sees and hears the newer session', 'ben', 5000,
      arrives(expected('ben', 'ana').map((track) => ({ ...track, number: NUMBERS.dan }))));
    await stays('nobody left or came, and the older session stays out', 'ben', 8000, (seen) => [
      ...notTold('ben', ['participantConnected', 'participantDisconnected'])(seen),
      ...notTold('dan', ['disconnected', 'reconnecting', 'signalReconnecting'])(seen),
      ...notTold('ana', ['connected', 'reconnecting', 'reconnected'])(seen),
    ]);
  },
};
