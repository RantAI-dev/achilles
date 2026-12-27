import { eachOther } from '../cast.ts';
import { arrives, leaks, report } from '../checks.ts';
import type { Case } from '../types.ts';

const DELETE = 'the host deletes the room';
const GONE = 'nothing comes after it';
const PEOPLE = ['ana', 'ben', 'cleo'] as const;

export const deleteRoom: Case = {
  name: 'delete-room',
  says: 'A deleted room ends for everyone, and they are told why.',
  people: PEOPLE,
  seconds: 10,
  broken: {
    what: 'everyone joins and sends again right after the room was deleted',
    fails: GONE,
    step: DELETE,
    async instead({ host, enter }) {
      await host.deleteRoom();
      await enter(PEOPLE);
    },
  },
  async run({ step, enter, until, stays, asks, host, room }) {
    await step('three people join and send', () => enter(PEOPLE));
    await until('everyone sees and hears everyone', 'ana', 5000, arrives(eachOther(PEOPLE)));
    await step('the server is asked for its rooms', async () => {
      if (!(await host.rooms()).includes(room)) throw new Error('the server does not list the room');
    });
    await step(DELETE, () => host.deleteRoom().then(() => {}));
    await until('everyone is told that the room was deleted', 'ana', 2000, (seen) =>
      PEOPLE.flatMap((who) => (report(seen, who, 'disconnected', { reason: 'ROOM_DELETED' }) ? [] : [`${who} was not told`])));
    await stays(GONE, 'ana', 4000, leaks(eachOther(PEOPLE)));
    await asks('the server does not list the room any more', 'ana', 5000, async () =>
      ((await host.rooms()).includes(room) ? ['it still does'] : []));
  },
};
