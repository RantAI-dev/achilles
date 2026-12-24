import { sentAway } from '../signals.ts';
import type { Case } from '../types.ts';
import { NOBODY } from '../wired.ts';

const DELETE = 'the host deletes the room';
const TOLD = 'everyone is told that the room was deleted, and the connections are closed';
const PEOPLE = ['ana', 'ben', 'cleo'] as const;

export const deleteTells: Case = {
  name: 'delete-tells-everyone',
  says: 'The server itself tells everyone that the room was deleted, also who is hidden, and closes the connections.',
  people: [],
  seconds: 5,
  setup: NOBODY,
  broken: {
    what: 'everyone is removed one by one, and the room stays',
    fails: TOLD,
    step: DELETE,
    instead: async ({ host }) => void (await Promise.all(PEOPLE.map((who) => host.remove(who)))),
  },
  async run({ step, until, asks, wired, host }) {
    await step('three people join, each in another way', async () => {
      await wired.join('ana');
      await wired.join('ben', { address: 'older' });
      await wired.join('cleo', {}, { hidden: true, canPublish: false });
    });
    await asks('the server lists all three', 'ana', 2000, async () => {
      const listed = (await host.people()).map(({ identity }) => identity).sort().join(', ');
      return listed === PEOPLE.join(', ') ? [] : [`it lists ${listed}`];
    });
    await step(DELETE, () => host.deleteRoom().then(() => {}));
    await until(TOLD, 'ana', 2000, (seen) => PEOPLE.flatMap((who) => sentAway(who, 'ROOM_DELETED')(seen)));
  },
};
