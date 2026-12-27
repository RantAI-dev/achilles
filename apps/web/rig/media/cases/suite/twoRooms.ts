import { eachOther, NUMBERS, type Name } from '../cast.ts';
import { arrives, mixedUp, told } from '../checks.ts';
import type { Case, Look } from '../types.ts';

const SECOND = 'cleo and dan join another room';
const APART = 'nothing of one room is in the other';
const ROOMS: readonly (readonly Name[])[] = [['ana', 'ben'], ['cleo', 'dan']];
const ALL = ROOMS.flat();

/** Every name in a report, whichever field it is in, and every number in a picture. */
const strangers: Look = ({ events }) =>
  ROOMS.flatMap((room) => {
    const others = ALL.filter((name) => !room.includes(name));
    return events.flatMap((e) => {
      if (e.k === 'state' && room.includes(e.who as Name)) {
        const text = JSON.stringify(e.detail ?? {});
        return others.filter((name) => text.includes(name)).map((name) => `${e.who} got ${e.name} of ${name}`);
      }
      if ((e.k !== 'picture' && e.k !== 'tone') || !room.includes(e.viewer as Name)) return [];
      if (others.includes(e.from as Name)) return [`${e.viewer} got a ${e.k} of ${e.from}`];
      return e.k === 'picture' && others.some((name) => NUMBERS[name] === e.saw) ? [`${e.viewer} saw the number ${e.saw}`] : [];
    });
  }).slice(0, 5);

export const twoRooms: Case = {
  name: 'two-rooms',
  says: 'Two rooms at once know nothing of each other.',
  people: ALL,
  seconds: 10,
  broken: { what: 'cleo and dan join the room of ana and ben', fails: APART, step: SECOND, instead: ({ enter }) => enter(['cleo', 'dan']) },
  async run({ step, enter, until, stays, asks, tell, host, room }) {
    await step('ana and ben join', () => enter(['ana', 'ben']));
    await step(SECOND, () => enter(['cleo', 'dan'], undefined, `${room}-other`));
    await step('ana and cleo send a message', async () => {
      await tell('ana', 'sendData', { text: 'from ana' });
      await tell('cleo', 'sendData', { text: 'from cleo' });
    });
    await stays(APART, 'ana', 5000, strangers);
    await until('each message comes to the other one in its room', 'ben', 5000, (seen) => [
      ...told('ben', 'data', { from: 'ana', text: 'from ana' })(seen),
      ...told('dan', 'data', { from: 'cleo', text: 'from cleo' })(seen),
    ]);
    const tracks = ROOMS.flatMap((people) => eachOther(people));
    await until('each room sees and hears itself', 'ana', 5000, arrives(tracks));
    await until('no sound of one room is in the other', 'ana', 5000, mixedUp(tracks));
    await asks('the server lists only ana and ben in their room', 'ana', 5000, async () => {
      const listed = (await host.people()).map(({ identity }) => identity).sort().join(', ');
      return listed === 'ana, ben' ? [] : [`it lists ${listed}`];
    });
  },
};
