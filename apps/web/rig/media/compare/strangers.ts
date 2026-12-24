/** People who were seen or heard on the track of somebody else, over all tries of a session. */
import type { Stranger } from '../run/result.ts';
import { type Role, sidesOf } from './serverLoad.ts';
import type { PairRecord } from './session.ts';

/** Of every try, also of one that is void: nothing that voids a run puts a person on a wrong track. */
export const strangersAt = (pairs: readonly PairRecord[], role: Role): Stranger[] =>
  pairs.flatMap((pair) => sidesOf(pair, role).flatMap(({ result }) => result?.strangers ?? []));

export function strangerText({ t, viewer, from, what, saw, length }: Stranger): string {
  const does = what === 'picture' ? 'sees' : 'hears';
  const unit = what === 'picture' ? 'pictures' : 'tones';
  return `${new Date(t).toISOString()}: ${viewer} ${does} ${from}, but got person ${saw}, ${unit} in a row: ${length}`;
}
