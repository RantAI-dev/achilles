import type { TokenKind } from '../../stack/token.ts';
import { KNOCKED } from '../../wire/protocol.ts';
import { report } from '../checks.ts';
import { newsOf } from '../signals.ts';
import type { Case } from '../types.ts';
import { NOBODY } from '../wired.ts';

const REFUSED = 'each is refused with 401, where one joins and where a token is checked';
const BAD: readonly TokenKind[] = ['signed with another secret', 'over', 'not valid yet', 'without the right to join', 'none'];
const DOORS = (['ours', 'older'] as const).flatMap((address) => (['join', 'check'] as const).map((at) => ({ address, at })));
/** Long enough for a server that collects the less urgent news of a room before it sends them. */
const BATCH_MS = 4000;

export const tokenRefused: Case = {
  name: 'token-refused',
  says: 'Without a good token nobody gets in, and the people in the room hear nothing of it.',
  people: [],
  seconds: 10,
  setup: NOBODY,
  broken: {
    what: 'the token that is over opens the door',
    fails: REFUSED,
    event: (e) => (e.k === 'state' && e.name === KNOCKED && e.detail?.about === 'over' ? { ...e, detail: { ...e.detail, status: 101 } } : e),
  },
  async run({ step, until, stays, asks, wired, host }) {
    await step('ana is in the room', () => wired.join('ana').then(() => {}));
    await step('eli asks with tokens that are not good', async () => {
      for (const door of DOORS) for (const kind of BAD) await wired.knock('eli', kind, door.address, door.at);
    });
    await until(REFUSED, 'eli', 1000, (seen) =>
      DOORS.flatMap((door) => BAD.flatMap((about) => {
        const status = report(seen, 'eli', KNOCKED, { ...door, about })?.detail?.status;
        return status === 401 ? [] : [`${status ?? 'no answer'} for a token ${about}, ${door.address}, ${door.at}`];
      })));
    await stays('ana hears of nobody', 'ana', BATCH_MS, (seen) => newsOf(seen, 'ana', 'eli').map(({ state }) => `ana was told that eli is ${state}`));
    await asks('the server lists only ana', 'ana', 1000, async () => {
      const listed = (await host.people()).map(({ identity }) => identity).join(', ');
      return listed === 'ana' ? [] : [`it lists ${listed}`];
    });
    // Or everybody is refused, and the case says nothing.
    await step('eli asks with a good token, and joins with it', async () => {
      for (const { address } of DOORS) await wired.knock('eli', 'good', address, 'check');
      await wired.join('eli');
    });
    await until('the good token is taken', 'eli', 1000, (seen) =>
      (['ours', 'older'] as const).flatMap((address) => (report(seen, 'eli', KNOCKED, { address, about: 'good', status: 200 }) ? [] : [`not for ${address}`])));
    await until('ana is told of eli now', 'ana', BATCH_MS, (seen) => (newsOf(seen, 'ana', 'eli').length > 0 ? [] : ['she was not']));
  },
};
