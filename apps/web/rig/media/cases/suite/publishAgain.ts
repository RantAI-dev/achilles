import { expected, NUMBERS, type Name } from '../cast.ts';
import { arrives, states } from '../checks.ts';
import type { Case, Look } from '../types.ts';

const ROUNDS = 5;
/** Each republished picture must arrive within 5 s. */
const ARRIVE_MS = 5000;
const VIEWERS: readonly Name[] = ['ben', 'cleo'];
const cameras = VIEWERS.flatMap((viewer) => expected(viewer, 'ana', ['camera']));

const RACE = 'ben subscribes as ana unpublishes, then ana publishes again';
const AFTER_RACE = 'after publishing again both viewers see ana camera';

const announced = (sid: string): Look => ({ events, start }) =>
  VIEWERS.flatMap((viewer) => {
    const found = states(events, viewer, 'trackSubscribed').some(
      (e) => e.t >= start && e.detail?.from === 'ana' && e.detail?.source === 'camera' && e.detail?.track === sid,
    );
    return found ? [] : [`${viewer} was not told about camera ${sid}`];
  });

export const publishAgain: Case = {
  name: 'publish-again',
  says: 'Republishing a camera five times replaces the old track for both viewers, and a subscribe racing unpublish recovers on republish.',
  people: ['ana', ...VIEWERS],
  seconds: 30,
  broken: {
    what: 'ana unpublishes during the race and never publishes again',
    fails: AFTER_RACE,
    step: RACE,
    async instead({ tell }) {
      await Promise.all([
        tell('ana', 'unpublish', { source: 'camera' }),
        tell('ben', 'subscribe', { from: 'ana', source: 'camera', on: true }).catch(() => null),
      ]);
    },
  },
  async run({ step, enter, tell, until, asks }) {
    await step('ana publishes camera, ben and cleo watch', () =>
      Promise.all([enter(['ana'], ['camera']), enter(VIEWERS, [])]).then(() => {}));
    await until('both viewers see ana camera', 'ben', ARRIVE_MS, arrives(cameras));
    const initial = await tell('ana', 'look', {});
    const anaSid = initial.me.sid;
    let currentTrack = initial.me.tracks.find((t) => t.source === 'camera')?.sid ?? '';

    const onlyCurrent = (sid: string, oldSid: string) => async () => {
      const views = await Promise.all(VIEWERS.map((viewer) => tell(viewer, 'look', {})));
      const problems: string[] = [];
      for (let i = 0; i < VIEWERS.length; i++) {
        const viewer = VIEWERS[i]!;
        const ana = views[i]!.others.find((p) => p.identity === 'ana');
        const cams = (ana?.tracks ?? []).filter((t) => t.source === 'camera');
        if (cams.some((t) => t.sid === oldSid)) problems.push(`${viewer} still keeps old track ${oldSid}`);
        if (cams.length !== 1 || cams[0]!.sid !== sid) {
          problems.push(`${viewer} has [${cams.map((t) => t.sid).join(', ')}], expected [${sid}]`);
        }
      }
      return problems;
    };

    for (let round = 1; round <= ROUNDS; round++) {
      const oldSid = currentTrack;
      await step(`round ${round}: ana unpublishes and immediately publishes camera again`, async () => {
        await tell('ana', 'unpublish', { source: 'camera' });
        const published = await tell('ana', 'publish', { source: 'camera', person: NUMBERS.ana });
        currentTrack = published.trackId;
      });
      await until(`round ${round}: new track is announced to both viewers`, 'ben', ARRIVE_MS, announced(currentTrack));
      await until(`round ${round}: new picture comes to both viewers`, 'ben', ARRIVE_MS, arrives(cameras));
      await asks(`round ${round}: nobody keeps the old track and ana sid is unchanged`, 'ben', ARRIVE_MS, async () => {
        const problems = await onlyCurrent(currentTrack, oldSid)();
        const nowSid = (await tell('ana', 'look', {})).me.sid;
        if (nowSid !== anaSid) problems.push(`ana sid changed from ${anaSid} to ${nowSid}`);
        return problems;
      });
    }

    const beforeRace = currentTrack;
    await step('ben stops watching ana camera before the race', () =>
      tell('ben', 'subscribe', { from: 'ana', source: 'camera', on: false }).then(() => {}));
    await until('ben is unsubscribed from ana camera', 'ben', ARRIVE_MS, ({ events, start }) =>
      states(events, 'ben', 'trackUnsubscribed').some((e) => e.t >= start && e.detail?.from === 'ana' && e.detail?.source === 'camera')
        ? []
        : ['ben got no trackUnsubscribed for ana camera']);
    await step(RACE, async () => {
      await Promise.all([
        tell('ana', 'unpublish', { source: 'camera' }),
        // Either ordering of the race is valid; missing track errors are expected if unpublish wins.
        tell('ben', 'subscribe', { from: 'ana', source: 'camera', on: true }).catch(() => null),
      ]);
      currentTrack = (await tell('ana', 'publish', { source: 'camera', person: NUMBERS.ana })).trackId;
    });
    await until(AFTER_RACE, 'ben', ARRIVE_MS, arrives(cameras));
    await asks('after the race nobody keeps the old track', 'ben', ARRIVE_MS, onlyCurrent(currentTrack, beforeRace));
  },
};
