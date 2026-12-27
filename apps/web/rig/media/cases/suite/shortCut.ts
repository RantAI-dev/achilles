import { blocked } from '../blocked.ts';
import { eachOther } from '../cast.ts';
import { arrives, notTold } from '../checks.ts';
import { NotTested, type Case } from '../types.ts';
import { moved, placeOf } from './keepsPlace.ts';

const CUT = 'nothing of ana gets through for 4 s';
const QUIET = 'nobody notices it';
const PEOPLE = ['ana', 'ben'] as const;
const CUT_MS = 4000;
/** From about 8 s on the client looks after its connection. In between nothing is sure. */
const LONGEST_MS = 5500;

const NEWS = [
  'signalReconnecting', 'reconnecting', 'reconnected', 'disconnected', 'participantConnected', 'participantDisconnected',
  'trackSubscribed', 'trackUnsubscribed', 'trackMuted', 'trackUnmuted',
];

export const shortCut: Case = {
  name: 'short-cut',
  says: 'A cut of 4 s passes without any event and without a lost track.',
  people: PEOPLE,
  seconds: 20,
  broken: {
    what: 'the client of ana has to connect again',
    fails: QUIET,
    step: CUT,
    instead: ({ tell }) => tell('ana', 'simulate', { scenario: 'signal-reconnect' }).then(() => {}),
  },
  async run(stage) {
    const { step, enter, until, stays, asks, hold } = stage;
    await step('ana and ben join and send', () => enter(PEOPLE));
    await until('both see and hear each other', 'ana', 5000, arrives(eachOther(PEOPLE)));
    const before = await placeOf(stage, 'ana', 'ben');
    await step(CUT, async () => {
      const mark = await hold('cut', CUT_MS);
      if (mark.end - mark.start > LONGEST_MS) throw new NotTested(`the cut took ${mark.end - mark.start} ms`);
      return blocked(mark, 'ana sent nothing during the cut');
    });
    await stays(QUIET, 'ana', 8000, (seen) => PEOPLE.flatMap((who) => notTold(who, NEWS)(seen)));
    await until('both see and hear each other again', 'ana', 5000, arrives(eachOther(PEOPLE)));
    await asks('ana has the same sid and the same tracks', 'ben', 10_000, () => moved(stage, 'ana', 'ben', before));
  },
};
