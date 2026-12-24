import { eachOther } from '../cast.ts';
import { arrives, onceEach } from '../checks.ts';
import type { Case } from '../types.ts';

const PEOPLE = ['ana', 'ben', 'cleo'] as const;
const BOTH = 'ana and ben send at the same moment';
const ONCE = 'every track came once';
const tracks = eachOther(PEOPLE).filter(({ from }) => from !== 'cleo');

export const sameMoment: Case = {
  name: 'same-moment',
  says: 'Two people who begin to send at the same moment both arrive, each track once.',
  people: PEOPLE,
  seconds: 16,
  broken: {
    what: 'a second report of the same track of ana',
    fails: ONCE,
    event: (e) => (e.k === 'state' && e.name === 'trackSubscribed' && e.detail?.from === 'ben' ? { ...e, detail: { ...e.detail, from: 'ana' } } : e),
  },
  async run({ step, enter, until, stays, tell }) {
    await step('three people join', () => enter(PEOPLE, []));
    await step(BOTH, async () => {
      await Promise.all((['ana', 'ben'] as const).flatMap((who, i) =>
        (['camera', 'microphone'] as const).map((source) => tell(who, 'publish', { source, person: i + 1 }))));
    });
    await until('both are seen and heard by everyone', 'cleo', 5000, arrives(tracks));
    await stays(ONCE, 'cleo', 10_000, onceEach(tracks));
  },
};
