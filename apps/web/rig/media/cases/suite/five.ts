import { eachOther } from '../cast.ts';
import { arrives, mixedUp } from '../checks.ts';
import type { Case } from '../types.ts';

const JOIN = 'five people join and send';
const ARRIVES = 'everyone sees and hears everyone';
const PEOPLE = ['ana', 'ben', 'cleo', 'dan', 'eli'] as const;

export const five: Case = {
  name: 'five',
  says: 'Five people who all send see and hear each other.',
  people: PEOPLE,
  seconds: 10,
  broken: {
    what: 'eli sends no sound',
    fails: ARRIVES,
    step: JOIN,
    instead: async ({ enter }) => {
      await Promise.all([enter(['ana', 'ben', 'cleo', 'dan']), enter(['eli'], ['camera'])]);
    },
  },
  async run({ step, enter, until, stays }) {
    await step(JOIN, () => enter(PEOPLE));
    await until(ARRIVES, 'ana', 5000, arrives(eachOther(PEOPLE)));
    await stays('nobody is taken for somebody else', 'ana', 3000, mixedUp(eachOther(PEOPLE)));
  },
};
