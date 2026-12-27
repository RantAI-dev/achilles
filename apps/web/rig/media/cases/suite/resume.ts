import { blocked } from '../blocked.ts';
import { eachOther } from '../cast.ts';
import { arrives, notTold, report, states, told } from '../checks.ts';
import type { Case, Seen, Stage } from '../types.ts';
import { moved, placeOf } from './keepsPlace.ts';

const PEOPLE = ['ana', 'ben'] as const;
const KEPT = 'ana keeps her sid and her tracks';
const LOST = ['reconnecting', 'disconnected', 'participantConnected', 'participantDisconnected', 'trackSubscribed', 'trackUnsubscribed'];

/** She may have begun to connect again, and then she has to be done with it. */
const settled = ({ events, start }: Seen): string[] => {
  const last = states(events, 'ana').filter((e) => e.t >= start && ['signalReconnecting', 'reconnected'].includes(e.name)).at(-1);
  return last?.name === 'signalReconnecting' ? ['ana is still connecting again'] : [];
};

const newConnection = async ({ tell, waitFor }: Stage) => {
  await tell('ana', 'simulate', { scenario: 'full-reconnect' });
  await waitFor(15_000, (seen) => report(seen, 'ana', 'reconnected') !== undefined);
};

async function meet(stage: Stage): Promise<string[]> {
  await stage.step('ana and ben join and send', () => stage.enter(PEOPLE));
  await stage.until('both see and hear each other', 'ana', 5000, arrives(eachOther(PEOPLE)));
  return placeOf(stage, 'ana', 'ben');
}

async function check(stage: Stage, ms: number) {
  await stage.stays('ana connects again quietly at most, and ben is told nothing', 'ana', ms, (seen) =>
    PEOPLE.flatMap((who) => notTold(who, LOST)(seen)));
  await stage.until('ana is done with it', 'ana', ms, settled);
}

const CUT = 'nothing of ana gets through for 8 s';
export const resumeAfterCut: Case = {
  name: 'resume-after-cut',
  says: 'After a cut of 8 s ana goes on in her place.',
  people: PEOPLE,
  seconds: 28,
  broken: { what: 'ana gets a new connection', fails: KEPT, step: CUT, instead: newConnection },
  async run(stage) {
    const before = await meet(stage);
    await stage.step(CUT, async () => blocked(await stage.hold('cut', 8000), 'ana sent nothing during the cut'));
    await stage.asks(KEPT, 'ben', 1000, () => moved(stage, 'ana', 'ben', before));
    await check(stage, 12_000);
    await stage.until('both see and hear each other again', 'ana', 12_000, arrives(eachOther(PEOPLE)));
    await stage.asks(KEPT, 'ben', 15_000, () => moved(stage, 'ana', 'ben', before));
    // Which of the two happens is up to the client. `resume-asked` is the one that always takes it up again.
    const resumed = await stage.waitFor(1, (seen) => report(seen, 'ana', 'reconnected') !== undefined);
    stage.note(resumed ? 'the client connected again and kept the place' : 'the client did not notice the cut');
  },
};

const ASKED = 'the client of ana drops its signalling and takes it up again';
export const resumeAsked: Case = {
  name: 'resume-asked',
  says: 'When only the signalling is lost ana goes on in her place.',
  people: PEOPLE,
  seconds: 16,
  broken: { what: 'ana gets a new connection', fails: KEPT, step: ASKED, instead: newConnection },
  async run(stage) {
    const before = await meet(stage);
    await stage.step(ASKED, () => stage.tell('ana', 'simulate', { scenario: 'signal-reconnect' }).then(() => {}));
    await stage.until('ana is connected again', 'ana', 8000, told('ana', 'reconnected'));
    await stage.asks(KEPT, 'ben', 9000, () => moved(stage, 'ana', 'ben', before));
    await stage.until('it was her signalling she took up again', 'ana', 9000, told('ana', 'signalReconnecting'));
    await check(stage, 9000);
    await stage.until('both see and hear each other again', 'ana', 9000, arrives(eachOther(PEOPLE)));
  },
};
