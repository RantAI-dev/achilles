import { eachOther, expected, NUMBERS } from '../cast.ts';
import { arrives, mixedUp, onceEach, report } from '../checks.ts';
import { NotTested, type Case } from '../types.ts';

const PEOPLE = ['ana', 'ben'] as const;
const PUBLISH = 'ana begins to send her camera and loses her signalling before media is agreed on';
const ONCE = 'the camera of ana came once';

/**
 * The break comes when the server has promised the track. One before that ends the publish with an error in
 * the client library, whatever the server does, and then there is no track to look for.
 */
export const resumePublish: Case = {
  name: 'resume-during-publish',
  says: 'A track that is published while the signalling breaks arrives, and only once.',
  people: PEOPLE,
  seconds: 25,
  broken: {
    what: 'the camera of ana is reported to ben a second time',
    fails: ONCE,
    event: (e) => (e.k === 'state' && e.name === 'trackSubscribed' && e.who === 'ben' && e.detail?.source === 'microphone' ? { ...e, t: e.t + 1, detail: { ...e.detail, source: 'camera' } } : e),
  },
  async run({ step, enter, until, stays, asks, tell, waitFor, note, host }) {
    await step('ana and ben join, ben sends', () => Promise.all([enter(['ana'], []), enter(['ben'])]).then(() => {}));
    await until('ana sees and hears ben', 'ana', 5000, arrives(expected('ana', 'ben')));
    await step(PUBLISH, async () => {
      const { ms } = await tell('ana', 'publish', { source: 'camera', person: NUMBERS.ana, loseSignal: 'promised' }, 40_000);
      note(`published after ${(ms / 1000).toFixed(1)} s`);
      const broke = await waitFor(5000, (seen) => report(seen, 'ana', 'signalReconnecting') !== undefined && report(seen, 'ana', 'reconnected') !== undefined);
      if (!broke) throw new NotTested('the signalling of ana did not break and come back');
      note(await waitFor(1, (seen) => report(seen, 'ana', 'reconnecting') !== undefined) ? 'the client joined again' : 'the client kept its place');
      await tell('ana', 'publish', { source: 'microphone', person: NUMBERS.ana });
    });
    await until('both see and hear each other', 'ben', 5000, arrives(eachOther(PEOPLE)));
    await stays(ONCE, 'ben', 10_000, onceEach(expected('ben', 'ana')));
    await asks('ben and the server have one camera of ana', 'ben', 12_000, async () => {
      const [ben, listed] = await Promise.all([tell('ben', 'look', {}), host.people()]);
      const cameras = ben.others.flatMap(({ tracks }) => tracks).filter(({ source }) => source === 'camera').length;
      const tracks = listed.find(({ identity }) => identity === 'ana')?.tracks?.length ?? 0;
      return [
        ...(cameras === 1 ? [] : [`ben has ${cameras} cameras of ana`]),
        ...(tracks === 2 ? [] : [`the server has ${tracks} tracks of ana, camera and microphone are 2`]),
      ];
    });
    await step('the call goes on', () => Promise.resolve());
    await until('both still see and hear each other', 'ben', 5000, arrives(eachOther(PEOPLE)));
    await stays('nobody is taken for somebody else', 'ben', 3000, mixedUp(eachOther(PEOPLE)));
  },
};
