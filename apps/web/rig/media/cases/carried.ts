import { validity } from '../metrics/validity.ts';
import { SIZES } from '../page/sizes.ts';
import type { CpuUse } from '../stack/stack.ts';
import type { RigEvent, Source } from '../types.ts';

/** Why a failure would say more about this machine than about the server, by the rules of the comparison. */
export function notCarried(given: {
  events: readonly RigEvent[];
  from: number;
  to: number;
  senders: readonly { who: string; source: Source }[];
  before: Record<string, CpuUse>;
  after: Record<string, CpuUse>;
}): string[] {
  const { events, from, to, senders, before, after } = given;
  const throttledShare = Object.fromEntries(Object.entries(after).map(([part, { periods, throttled }]) => {
    const passed = periods - (before[part]?.periods ?? 0);
    // The first person in a browser gives it its name. The server is not among them: held back, it has a bad result.
    return [`the browser of ${part}`, passed > 0 ? (throttled - (before[part]?.throttled ?? 0)) / passed : 0];
  }));
  return validity({
    events,
    steps: [{ step: 'clean', start: from, end: to }],
    senders: senders.map((sender) => ({ ...sender, fps: SIZES.small.fps })),
    throttledShare,
  }).reasons.map(({ text }) => text);
}

/**
 * One reason of each kind, and how many more there are: nine pages on a busy machine give a hundred. The
 * events have them all, but for the containers that were held back: each of those is named.
 */
export function inShort(reasons: readonly string[]): string {
  const kinds = new Map<string, string[]>();
  for (const reason of reasons) {
    const kind = reason.includes(': throttled') ? reason : reason.slice(reason.indexOf(': ')).replace(/\d+/g, '');
    kinds.set(kind, [...(kinds.get(kind) ?? []), reason]);
  }
  return [...kinds.values()].map(([first, ...more]) => (more.length > 0 ? `${first} (and ${more.length} more like it)` : first)).join(', ');
}
