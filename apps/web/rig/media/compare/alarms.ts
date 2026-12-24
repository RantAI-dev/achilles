/** What has to be read before any number, and makes a session no pass whatever its rows say. */
import type { Meta } from './report.ts';
import { type Role, sidesOf } from './serverLoad.ts';
import type { PairRecord } from './session.ts';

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

export const alarms = (meta: Meta, pairs: readonly PairRecord[]): string[] => neverStarted(meta, pairs);
