/** Puts the numbers, the void reasons and the server's own view next to each start. */
import { validity } from '../metrics/validity.ts';
import type { RigEvent } from '../types.ts';
import { congestion, isLiveKit, stateChanges, type Congestion } from '../metrics/allocator.ts';
import { joinNumbers, type JoinNumbers } from './joinNumbers.ts';
import type { Driven, Start } from './records.ts';
import { shareNumbers, type ShareNumbers } from './shareNumbers.ts';
import { VIEWER } from './stage.ts';
import { voidReasons } from './voided.ts';

export interface JudgedStart extends Start {
  void: string[];
  share?: ShareNumbers;
  join?: JoinNumbers;
  /** Share only. Null when the server's log has no line about it. */
  allocator?: Congestion | null;
}

export interface Judged extends Omit<Driven, 'starts'> {
  starts: JudgedStart[];
  liveKit: boolean;
}

export function judged(driven: Driven, events: readonly RigEvent[], serverLog: string): Judged {
  const changes = stateChanges(serverLog);
  // Shaping that was not in place voids every start: the counters cover the whole session.
  const shaping = driven.mark
    ? validity({ events: [], steps: [driven.mark], senders: [], throttledShare: {} }).reasons.map(({ text }) => text)
    : driven.shape === 'clean' ? [] : ['the counters of the shaping were not read'];
  return {
    ...driven,
    liveKit: isLiveKit(serverLog),
    starts: driven.starts.map((start) => ({
      ...start,
      void: [...shaping, ...voidReasons(events, start, driven.what)],
      ...(driven.what === 'share'
        ? { share: shareNumbers(events, start), allocator: congestion(changes, VIEWER, start.asked, start.end) }
        : { join: joinNumbers(events, start) }),
    })),
  };
}
