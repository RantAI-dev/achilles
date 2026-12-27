import { eachOther } from '../cast.ts';
import { arrives, keepsNumbers, mixedUp } from '../checks.ts';
import type { Case } from '../types.ts';

const ARRIVES = 'both see and hear each other';
const PEOPLE = ['ana', 'ben'] as const;

export const oneToOne: Case = {
  name: 'one-to-one',
  says: 'Two people see and hear each other.',
  people: PEOPLE,
  seconds: 8,
  broken: {
    what: 'the pictures of ben carry the number of somebody else',
    fails: ARRIVES,
    event: (e) => (e.k === 'picture' && e.from === 'ben' ? { ...e, saw: 9 } : e),
  },
  async run({ step, enter, until, stays }) {
    await step('ana and ben join and send', () => enter(PEOPLE));
    await until(ARRIVES, 'ana', 5000, arrives(eachOther(PEOPLE)));
    await stays('nobody is taken for somebody else', 'ana', 3000, mixedUp(eachOther(PEOPLE)));
    for (const who of PEOPLE) await until(`the answer keeps the codec numbers ${who} offered`, who, 5000, keepsNumbers(who));
  },
};
