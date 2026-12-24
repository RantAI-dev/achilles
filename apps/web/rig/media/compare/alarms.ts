/** What has to be read before any number, and makes a session no pass whatever its rows say. */
import type { Meta } from './report.ts';
import { type Role, sidesOf } from './serverLoad.ts';
import type { PairRecord } from './session.ts';
import { strangersAt } from './strangers.ts';

const ROLES: readonly Role[] = ['reference', 'candidate'];

/** How many tries a server had, when it did not start in any of them. */
function triesWithoutStart(pairs: readonly PairRecord[], role: Role): number {
  const sides = pairs.flatMap((pair) => sidesOf(pair, role));
  return sides.every(({ result }) => result?.serverStarted === false) ? sides.length : 0;
}

export function neverStarted(meta: Meta, pairs: readonly PairRecord[]): string[] {
  return ROLES.flatMap((role) => {
    const tries = triesWithoutStart(pairs, role);
    const name = meta.servers[role].name;
    return tries > 0 ? [`The ${role} ${name} did not start in any of ${tries} tries. This is not a pass.`] : [];
  });
}

/** One confirmed picture or sound is enough: no number of good runs makes up for it. */
function wrongPeople(pairs: readonly PairRecord[]): string[] {
  const confirmed = (role: Role) => strangersAt(pairs, role).filter((one) => one.confirmed).length;
  const [candidate, reference] = [confirmed('candidate'), confirmed('reference')];
  return [
    ...(candidate ? [`FAIL: the picture or the sound of a wrong person on the candidate's side, ${candidate} times.`] : []),
    ...(reference
      ? [`The picture or the sound of a wrong person on the reference's side, ${reference} times: the instrument or the reference is in doubt. This is not a pass.`]
      : []),
  ];
}

export const alarms = (meta: Meta, pairs: readonly PairRecord[]): string[] => [...wrongPeople(pairs), ...neverStarted(meta, pairs)];
