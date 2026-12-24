import { NOT_ALLOWED } from '../host.ts';
import { joinAnswerOf } from '../signals.ts';
import type { Case } from '../types.ts';
import { NOBODY } from '../wired.ts';

const EMPTIES = 'the only one leaves the second room';
const EMPTY = 'the room without people is not in the list any more';
/** Long enough for a server that counts the people of a room every few seconds. */
const COUNT_MS = 10_000;
/** What an answer to a question may take on top of the time the server itself gives a room. */
const MORE_MS = 10_000;
/** Our product asks for 20 s when it makes a room. The case waits for all of it, so much more than that fails at once. */
const MOST_STAY_S = 30;
const PEOPLE = ['ana', 'ben', 'cleo'] as const;

export const roomList: Case = {
  name: 'room-list',
  says: 'The list has the rooms with people in them and how many, and only who has the right gets it.',
  people: [],
  seconds: 40,
  setup: NOBODY,
  broken: { what: 'the only one stays in the second room', fails: EMPTY, step: EMPTIES },
  async run(stage) {
    const { step, until, asks, wired, host, room, note } = stage;
    const second = `${room}-other`;
    /** The case before this one leaves a room without people, which is listed for a while. */
    const before = new Set<string>();
    /** The sid of each room, as the first answer to a join told it. */
    const sids = new Map<string, string>();
    let staysFor = 0;
    /** The list has each of our rooms once with so many people, or not at all with null, and no room that nobody made. */
    const has = (ours: number | null, other: number | null) => async () => {
      const wanted = new Map([[room, ours], [second, other]]);
      const rooms = (await host.roomSizes()).filter(({ sid }) => !before.has(sid));
      return [
        ...[...wanted].flatMap(([name, people]) => {
          const is = rooms.filter((each) => each.name === name).map((each) => `there as ${each.sid} with ${each.people}`).join(' and ') || 'not there';
          const should = people === null ? 'not there' : `there as ${sids.get(name)} with ${people}`;
          return is === should ? [] : [`${name} is ${is}, and not: ${should}`];
        }),
        ...rooms.filter(({ name }) => !wanted.has(name)).map(({ name }) => `${name} is in the list, and nobody made it`),
      ];
    };

    await step('the server lists the rooms from before', async () => (await host.roomSizes()).forEach(({ sid }) => before.add(sid)));
    await step('three people join one room, and one another', async () => {
      await Promise.all(PEOPLE.map((who) => wired.join(who)));
      await wired.join('dan', {}, { room: second });
    });
    await until('each is told a room, and who joins the same room the same one', 'ana', 1000, (seen) => {
      const sidOf = (who: string) => joinAnswerOf(seen, who)?.room?.sid;
      const [first, ...more] = PEOPLE.map(sidOf);
      const other = sidOf('dan');
      if (!first || !other || first === other || more.some((sid) => sid !== first)) return [`they were told ${[first, ...more, other].join(', ')}`];
      sids.set(room, first).set(second, other);
      return [];
    });
    await until('the server says how long a room without people stays', 'dan', 1000, (seen) => {
      const seconds = joinAnswerOf(seen, 'dan')?.room?.departureTimeout ?? 0;
      staysFor = seconds * 1000;
      return seconds > 0 && seconds <= MOST_STAY_S ? [] : [`${seconds} s, and it has to be more than 0 and at most ${MOST_STAY_S}`];
    });
    await asks('the list has both rooms with the right number', 'ana', COUNT_MS, has(PEOPLE.length, 1));
    await step('one of three leaves', () => wired.leave('cleo').then(() => {}));
    await asks('the list has one less', 'ana', COUNT_MS, has(PEOPLE.length - 1, 1));
    await asks('who may not list gets no list', 'ana', 1000, async () => {
      const grants = [{ roomCreate: true }, { roomAdmin: true, room }] as const;
      const answers = await Promise.all(grants.map((grant) => host.ask('ListRooms', {}, grant)));
      return answers.flatMap(({ status, body }, i) => [
        ...(NOT_ALLOWED.includes(status) ? [] : [`${status} for ${JSON.stringify(grants[i])}`]),
        ...((body as { rooms?: unknown } | null)?.rooms === undefined ? [] : [`a list for ${JSON.stringify(grants[i])}`]),
      ]);
    });
    await step(EMPTIES, () => wired.leave('dan').then(() => {}));
    const left = Date.now();
    await asks(EMPTY, 'dan', staysFor + MORE_MS, has(PEOPLE.length - 1, null));
    note(`gone after ${((Date.now() - left) / 1000).toFixed(1)} s`);
    await step('the host deletes the first room', () => host.deleteRoom().then(() => {}));
    await asks('the deleted room is not in the list', 'ana', 5000, has(null, null));
  },
};
