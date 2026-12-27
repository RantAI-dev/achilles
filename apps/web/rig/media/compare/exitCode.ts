/** How `pairs.ts` ends, for a script that starts it. */
import { alarms } from './alarms.ts';
import type { Meta } from './report.ts';
import type { PairRecord } from './session.ts';

/** 130 when it was stopped, 1 when it measured nothing or the report begins with an alarm, else 0. */
export function exitCode(meta: Meta, pairs: readonly PairRecord[], stopped: boolean): number {
  if (stopped) return 130;
  return alarms(meta, pairs).length > 0 || pairs.every((pair) => pair.voidBecause.length > 0) ? 1 : 0;
}
