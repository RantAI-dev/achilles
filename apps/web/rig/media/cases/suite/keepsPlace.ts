/** What the cases share in which somebody loses the connection and keeps the place in the room. */
import type { Commands, PersonView } from '../../driver/protocol.ts';
import type { Name } from '../cast.ts';
import type { Stage } from '../types.ts';

const said = ({ sid, tracks }: PersonView): string =>
  `${sid} with ${tracks.map((track) => `${track.source} ${track.sid}`).sort().join(', ')}`;
type Room = Commands['look']['gives'];
const inRoom = (room: Room, who: Name): string => {
  const person = room.me.identity === who ? room.me : room.others.find(({ identity }) => identity === who);
  return person ? said(person) : 'nobody';
};

/** The sid and tracks of a person as she and somebody else have them, to compare with later. */
export async function placeOf({ tell }: Stage, who: Name, viewer: Name): Promise<string[]> {
  const [own, other] = await Promise.all([tell(who, 'look', {}), tell(viewer, 'look', {})]);
  return [`${who} has ${inRoom(own, who)}`, `${viewer} has ${inRoom(other, who)}`];
}

/** What is not as it was. */
export async function moved(stage: Stage, who: Name, viewer: Name, before: readonly string[]): Promise<string[]> {
  const now = await placeOf(stage, who, viewer);
  return now.flatMap((place, i) => (place === before[i] ? [] : [`before: ${before[i]}, now: ${place}`]));
}
