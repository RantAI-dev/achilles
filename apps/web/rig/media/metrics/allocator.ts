/** What the server's log says about its stream allocator, the part that decides a link is congested. */

export interface StateChange {
  t: number;
  participant: string;
  from: string;
  to: string;
}

const LINE = 'stream allocator: state change';
const CONGESTED = 'DEFICIENT';
/** The state an allocator begins in. */
const OPEN = 'STABLE';

const text = (line: string, name: string) => new RegExp(`"${name}": ?"([^"]*)"`).exec(line)?.[1];

/** Reads by the text of a line, so that the source file and line a server names do not matter. */
export function stateChanges(log: string): StateChange[] {
  return log.split('\n').flatMap((line) => {
    if (!line.includes(LINE)) return [];
    // Cut to milliseconds: not every parser takes the nanoseconds docker writes.
    const stamp = /(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?)\d*Z/.exec(line)?.[1];
    const [participant, from, to] = [text(line, 'participant'), text(line, 'from'), text(line, 'to')];
    if (!stamp || participant === undefined || !from || !to) return [];
    return [{ t: Date.parse(`${stamp}Z`), participant, from, to }];
  });
}

export interface Congestion {
  /** The state when the start began. */
  began: string;
  /** Milliseconds from the command to the first change to `DEFICIENT`, null without one. */
  turnedAfterMs: number | null;
  /** Time spent in `DEFICIENT` between the command and the end of the watching. */
  deficientMs: number;
  /** Still `DEFICIENT` when the watching ended. */
  stayed: boolean;
}

/**
 * For one participant and one stretch of time. Null when no line names the participant: a server
 * that wrote nothing about a link is not one that never found it congested. With `writesChanges` the
 * server would have written a change, so without a line the state is `STABLE` and nothing happened.
 */
export function congestion(changes: readonly StateChange[], participant: string, asked: number, end: number, writesChanges = false): Congestion | null {
  const own = changes.filter((change) => change.participant === participant).sort((a, b) => a.t - b.t);
  if (own.length === 0 && !writesChanges) return null;
  const began = own.filter(({ t }) => t <= asked).at(-1)?.to ?? own[0]?.from ?? OPEN;
  let since = began === CONGESTED ? asked : null;
  let turnedAfterMs: number | null = null;
  let deficientMs = 0;
  for (const { t, to } of own) {
    if (t <= asked || t > end) continue;
    if (to === CONGESTED) {
      if (since === null) {
        since = t;
        turnedAfterMs ??= t - asked;
      }
    } else if (since !== null) {
      deficientMs += t - since;
      since = null;
    }
  }
  return { began, turnedAfterMs, deficientMs: deficientMs + (since === null ? 0 : end - since), stayed: since !== null };
}

/** LiveKit writes a line only when the state changes, so its silence has another meaning than that of others. */
export const isLiveKit = (log: string): boolean => log.includes('starting LiveKit server');
