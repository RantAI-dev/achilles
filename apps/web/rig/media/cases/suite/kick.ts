import { eachOther, expected } from '../cast.ts';
import { arrives, leaks, notTold, report } from '../checks.ts';
import type { Case } from '../types.ts';

const KICK = 'the host removes ana';
const GONE = 'nothing comes from ana or to her after it, and she does not come back';
const PEOPLE = ['ana', 'ben', 'cleo'] as const;
const VIEWERS = ['ben', 'cleo'] as const;

export const kick: Case = {
  name: 'kick',
  says: 'Who is removed by the host is told why, is gone for everyone, and does not come back.',
  people: PEOPLE,
  seconds: 12,
  broken: {
    what: 'ana joins and sends again right after she was removed',
    fails: GONE,
    step: KICK,
    async instead({ host, enter }) {
      await host.remove('ana');
      await enter(['ana']);
    },
  },
  async run({ step, enter, until, stays, host }) {
    await step('three people join and send', () => enter(PEOPLE));
    await until('everyone sees and hears everyone', 'ben', 5000, arrives(eachOther(PEOPLE)));
    await step(KICK, () => host.remove('ana').then(() => {}));
    await until('ana is told that she was removed, and the others that she left', 'ana', 2000, (seen) => [
      ...(report(seen, 'ana', 'disconnected', { reason: 'PARTICIPANT_REMOVED' }) ? [] : ['ana was not told why she is out']),
      ...VIEWERS.flatMap((who) => (report(seen, who, 'participantDisconnected', { person: 'ana' }) ? [] : [`${who} was not told`])),
    ]);
    await stays(GONE, 'ben', 6000, (seen) => [
      ...leaks(VIEWERS.flatMap((other) => [...expected(other, 'ana'), ...expected('ana', other)]))(seen),
      ...VIEWERS.flatMap((who) => notTold(who, ['participantConnected'], { person: 'ana' })(seen)),
    ]);
    await step('the call goes on', () => Promise.resolve());
    await until('the others still see and hear each other', 'ben', 5000, arrives(eachOther(VIEWERS)));
  },
};
