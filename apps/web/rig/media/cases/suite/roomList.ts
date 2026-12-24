import type { Case, Stage } from '../types.ts';
import { NOBODY } from '../wired.ts';

const EMPTIES = 'the only one leaves the second room';
const EMPTY = 'the room without people is not in the list any more';
/** Long enough for a server that counts the people of a room every few seconds. */
const COUNT_MS = 10_000;
/** What an answer to a question may take on top of the time the server itself gives a room. */
const MORE_MS = 10_000;
const PEOPLE = ['ana', 'ben', 'cleo'] as const;

/** How many people the list has in a room, null when it does not have the room. */
const sizeOf = async ({ host }: Stage, room: string) => (await host.roomSizes()).find(({ name }) => name === room)?.people ?? null;
const has = (stage: Stage, room: string, wanted: number | null) => async () => {
  const people = await sizeOf(stage, room);
  const words = (size: number | null) => (size === null ? 'is not in the list' : `is in the list with ${size}`);
  return people === wanted ? [] : [`${room} ${words(people)}, and not: ${words(wanted)}`];
};

export const roomList: Case = {
  name: 'room-list',
  says: 'The list has the rooms with people in them and how many, and only who has the right gets it.',
  people: [],
  seconds: 45,
  setup: NOBODY,
  broken: { what: 'the only one stays in the second room', fails: EMPTY, step: EMPTIES },
  async run(stage) {
    const { step, asks, wired, host, room, note } = stage;
    const second = `${room}-other`;
    let staysFor = 0;
    await step('three people join one room, and one another', async () => {
      await Promise.all(PEOPLE.map((who) => wired.join(who)));
      const { room: told } = (await wired.join('dan', {}, { room: second })) as { room: { departureTimeout: number } };
      staysFor = told.departureTimeout * 1000;
    });
    await asks('the list has both rooms with the right number', 'ana', COUNT_MS, async () =>
      [...(await has(stage, room, PEOPLE.length)()), ...(await has(stage, second, 1)())]);
    await step('one of three leaves', () => wired.leave('cleo').then(() => {}));
    await asks('the list has one less', 'ana', COUNT_MS, has(stage, room, PEOPLE.length - 1));
    await asks('who may not list gets no list', 'ana', 1000, async () => {
      const grants = [{ roomCreate: true }, { roomAdmin: true, room }] as const;
      const statuses = await Promise.all(grants.map((grant) => host.statusOf('ListRooms', {}, grant)));
      return statuses.flatMap((status, i) => (status === 401 ? [] : [`${status} for ${JSON.stringify(grants[i])}`]));
    });
    await step(EMPTIES, () => wired.leave('dan').then(() => {}));
    const left = Date.now();
    await asks(EMPTY, 'dan', staysFor + MORE_MS, has(stage, second, null));
    note(`gone after ${((Date.now() - left) / 1000).toFixed(1)} s`);
    await step('the host deletes the first room', () => host.deleteRoom().then(() => {}));
    await asks('the deleted room is not in the list', 'ana', 5000, has(stage, room, null));
  },
};
