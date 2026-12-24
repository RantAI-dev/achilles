import { eachOther } from '../cast.ts';
import { arrives, notTold, onceEach, report } from '../checks.ts';
import { NotTested, type Case } from '../types.ts';

const PEOPLE = ['ana', 'ben'] as const;
const CUT = 'nothing of ana gets through until she is gone for ben';
const NEW = 'ana is there once, under a new sid, for everyone and for the server';
const CUT_MS = 20_000;
/** As long as the server keeps her place she may take it up again, so the cut waits until both sides have given it up. */
const LONGEST_MS = 40_000;

export const fullReconnect: Case = {
  name: 'full-reconnect',
  says: 'After a cut in which she lost her place ana joins again by herself, and nobody has her twice.',
  people: PEOPLE,
  seconds: 45,
  broken: {
    what: 'ana only takes up her signalling again and keeps her place',
    fails: NEW,
    step: CUT,
    instead: ({ tell }) => tell('ana', 'simulate', { scenario: 'signal-reconnect' }).then(() => {}),
  },
  async run({ step, enter, until, stays, asks, begin, waitFor, tell, host }) {
    await step('ana and ben join and send', () => enter(PEOPLE));
    await until('both see and hear each other', 'ana', 5000, arrives(eachOther(PEOPLE)));
    const old = (await tell('ana', 'look', {})).me.sid;
    await step(CUT, async () => {
      const end = await begin('cut');
      let cutFrom: number | undefined;
      const gaveUp = await waitFor(LONGEST_MS, (seen) =>
        seen.by - (cutFrom ??= seen.by) >= CUT_MS && report(seen, 'ana', 'reconnecting') !== undefined && report(seen, 'ben', 'participantDisconnected', { person: 'ana' }) !== undefined);
      const mark = await end();
      if (!gaveUp) throw new NotTested(`ana and the server did not both give up her place in ${LONGEST_MS / 1000} s`);
      return mark;
    });
    await asks(NEW, 'ben', 20_000, async () => {
      const [ana, ben, listed] = await Promise.all([tell('ana', 'look', {}), tell('ben', 'look', {}), host.people()]);
      const sid = ana.me.sid;
      const others = ben.others.map((person) => `${person.identity} ${person.sid}`).join(', ');
      const onServer = listed.map((person) => `${person.identity} ${person.sid}`).sort().join(', ');
      return [
        ...(ana.state === 'connected' && sid !== old ? [] : [`ana is ${ana.state} with ${sid}, before it was ${old}`]),
        ...(others === `ana ${sid}` ? [] : [`ben has ${others || 'nobody'}`]),
        ...(onServer === `ana ${sid}, ben ${ben.me.sid}` ? [] : [`the server lists ${onServer}`]),
      ];
    });
    await until('both see and hear each other again', 'ana', 20_000, arrives(eachOther(PEOPLE)));
    await until('each track came back once', 'ana', 20_000, onceEach(eachOther(PEOPLE)));
    await step('the call goes on', () => Promise.resolve());
    await stays('nobody and nothing comes a second time', 'ben', 3000, (seen) =>
      PEOPLE.flatMap((who) => notTold(who, ['participantConnected', 'trackSubscribed'])(seen)));
  },
};
