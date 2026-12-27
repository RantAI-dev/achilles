import type { StepName, TcCounters } from '../types.ts';

/** What a slow link lets through, in bits per second. */
export const LINK_RATE: Partial<Record<StepName, number>> = { rate400: 400_000, rate600: 600_000 };
/** Packets that wait for a slow link. What does not fit is dropped. */
const QUEUE_PACKETS = 60;
/** A full packet with its Ethernet header, which is how the queue counts it. */
const PACKET_BYTES = 1514;
/** `netem` saves up no credit, so the most that can leave at once is a full queue. */
export const BURST_BYTES = QUEUE_PACKETS * PACKET_BYTES;

const slowLink = (kbit: number): string => `rate ${kbit}kbit limit ${QUEUE_PACKETS}`;

/** The network settings of the plan as `netem` arguments, the same in both directions. */
const NETEM: Record<Exclude<StepName, 'clean'>, string> = {
  rate400: slowLink(LINK_RATE.rate400! / 1000),
  rate600: slowLink(LINK_RATE.rate600! / 1000),
  loss10: 'loss 10% limit 2000',
  jitter: 'delay 80ms 30ms distribution normal loss 3% limit 2000',
  // Packets wait for the next slot and leave together, in order. For a stream of packets the wait in
  // a slot is 47 ms with a spread of 29, so 33 ms in front gives the 80 and 30 ms of `jitter`.
  bunched: 'delay 33ms loss 3% limit 2000 slot 60ms 120ms',
  cut: 'loss 100%',
  tcponly: 'loss 100%',
  // Jitter and next to no loss. Here too packets overtake each other in the first and keep their
  // order in the second: the wait for a slot of 83 to 166 ms is 65 ms with a spread of 40, and 15 ms
  // in front make that the 80 and 40 ms of the first.
  jitter40: 'delay 80ms 40ms distribution normal loss 1% limit 2000',
  bunched40: 'delay 15ms loss 1% limit 2000 slot 83ms 166ms',
};

/** The random loss a step asks for, as a share. Absent where the drops depend on the traffic. */
export const EXPECTED_LOSS: Partial<Record<StepName, number>> = { loss10: 0.1, jitter: 0.03, bunched: 0.03, cut: 1, jitter40: 0.01, bunched40: 0.01 };

/** The other end of the shaped link, as seen from the sending side. */
export interface Peer {
  ip: string;
  mac: string;
}

// Bands of the root queue. Everything starts in OTHER, for example the link between page and driver.
const OTHER = '1:1';
const BYPASS = '1:3';
const SHAPED = '1:4';
const BYPASS_QUEUE = '30:';
const SHAPED_QUEUE = '40:';

/**
 * Otherwise a TCP buffer of up to 64 kB counts as one packet for queue and loss. A connection reads
 * the limit when it opens, so this runs before a browser starts.
 */
export const SINGLE_SEGMENTS: string[] = ['ip', 'link', 'set', 'dev', 'eth0', 'gso_max_segs', '1'];

/**
 * The commands that shape everything sent to `peer`. Packets to the peer's hardware address that the
 * address filter did not catch land in a band of their own and are counted there.
 */
export function shapeCommands(step: Exclude<StepName, 'clean'>, peer: Peer): string[][] {
  return commands(NETEM[step], step === 'tcponly', peer);
}

/** A link of any rate, to be set on one side only. */
export const upCommands = (kbit: number, peer: Peer): string[][] => commands(slowLink(kbit), false, peer);

function commands(netem: string, onlyUdp: boolean, peer: Peer): string[][] {
  if (!/^\d+(\.\d+){3}$/.test(peer.ip)) throw new Error(`not an address: ${peer.ip}`);
  if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(peer.mac)) throw new Error(`not a hardware address: ${peer.mac}`);
  const queue = (parent: string, handle: string, kind: string) =>
    `tc qdisc add dev eth0 parent ${parent} handle ${handle} ${kind}`;
  const filter = (rest: string) => `tc filter add dev eth0 parent 1: ${rest}`;
  const toPeer =
    onlyUdp
      ? [
          filter(`protocol ip prio 1 u32 match ip dst ${peer.ip}/32 match ip protocol 17 0xff flowid ${SHAPED}`),
          filter(`protocol ip prio 2 u32 match ip dst ${peer.ip}/32 flowid ${OTHER}`),
        ]
      : [filter(`protocol ip prio 1 u32 match ip dst ${peer.ip}/32 flowid ${SHAPED}`)];
  return [
    `tc qdisc add dev eth0 root handle 1: prio bands 4 priomap${' 0'.repeat(16)}`,
    queue(OTHER, '10:', 'pfifo limit 1000'),
    queue(BYPASS, BYPASS_QUEUE, 'pfifo limit 1000'),
    queue(SHAPED, SHAPED_QUEUE, `netem ${netem}`),
    ...toPeer,
    filter(`protocol arp prio 3 u32 match u32 0 0 flowid ${OTHER}`),
    filter(`protocol all prio 4 u32 match ether dst ${peer.mac} flowid ${BYPASS}`),
  ].map((line) => line.split(' '));
}

/**
 * Prints the time in milliseconds. It runs next to `tc`, because reaching into a container takes up
 * to a second and a half on a busy machine and a step must not count that.
 */
export const PRINT_TIME: string[] = ['date', '+%s%3N'];

/** Prints the counters and takes the shaping away in one go, so nothing is sent unseen in between. */
export const READ_AND_CLEAR: string[][] = [
  ['tc', '-s', '-j', 'qdisc', 'show', 'dev', 'eth0'],
  ['tc', 'qdisc', 'del', 'dev', 'eth0', 'root'],
  PRINT_TIME,
];

/** Takes away what a failed step left, also when that is nothing, and prints what is there afterwards. */
export const CLEAR: string[][] = [
  ['tc', 'qdisc', 'del', 'dev', 'eth0', 'root', '||', 'true'],
  ['tc', '-j', 'qdisc', 'show', 'dev', 'eth0'],
];

/** Whether `CLEAR` left none of our queues. The root one has a handle that the system never gives by itself. */
export const isClear = (json: string): boolean => !(JSON.parse(json) as QueueRow[]).some(({ handle }) => handle === '1:');

/** The time that `PRINT_TIME` wrote as the last line. */
export function parseTime(out: string): number {
  const line = out.trimEnd().split('\n').at(-1) ?? '';
  if (!/^\d{13}$/.test(line)) throw new Error(`not a time: ${line.slice(0, 80)}`);
  return Number(line);
}

/** Reads what `READ_AND_CLEAR` printed. */
export function parseCleared(out: string): { counters: TcCounters; at: number } {
  const lines = out.trimEnd().split('\n');
  return { counters: parseCounters(lines.slice(0, -1).join('\n')), at: parseTime(out) };
}

interface QueueRow {
  handle: string;
  bytes: number;
  packets: number;
  drops: number;
}

/** Reads the counters out of `tc -s -j qdisc show`. */
export function parseCounters(json: string): TcCounters {
  const rows = JSON.parse(json) as QueueRow[];
  const row = (handle: string) => {
    const found = rows.find((each) => each.handle === handle);
    if (!found) throw new Error(`the queue ${handle} is gone, so the shaping was not in place`);
    return found;
  };
  // A count that is missing or no number would pass every limit it is held against.
  const count = (handle: string, name: 'packets' | 'bytes' | 'drops'): number => {
    const value = row(handle)[name];
    if (!Number.isFinite(value) || value < 0) throw new Error(`the queue ${handle} has no count of ${name}: ${String(value)}`);
    return value;
  };
  return {
    sentPackets: count(SHAPED_QUEUE, 'packets'),
    sentBytes: count(SHAPED_QUEUE, 'bytes'),
    droppedPackets: count(SHAPED_QUEUE, 'drops'),
    bypassedPackets: count(BYPASS_QUEUE, 'packets') + count(BYPASS_QUEUE, 'drops'),
  };
}

/** Share of the packets that were dropped, null when there was no traffic to judge. */
export function lossShare(counters: TcCounters): number | null {
  const all = counters.sentPackets + counters.droppedPackets;
  return all === 0 ? null : counters.droppedPackets / all;
}

/** What shaping the way up alone left behind: only that direction has counters. */
export interface UpMark {
  kbit: number;
  start: number;
  end: number;
  up: TcCounters;
}

export function upFaults({ kbit, start, end, up }: UpMark, planned?: number): string[] {
  const reasons = up.bypassedPackets > 0 ? ['slow up: traffic went around the filter'] : [];
  // Of a stored run: a count that is missing would pass every check below.
  if (![up.sentPackets, up.sentBytes, up.droppedPackets, up.bypassedPackets].every(Number.isFinite)) {
    reasons.push('slow up: a count of the limiter is missing');
  }
  if (planned !== undefined && kbit !== planned) reasons.push(`slow up: set to ${kbit} kbit/s instead of ${planned}`);
  // A line that nothing went through was not tried.
  if (up.sentPackets === 0 || up.sentBytes === 0) reasons.push('slow up: nothing went through the limiter');
  // The same room above the rate as a rate step has: a tenth, and one full queue.
  if (up.sentBytes > ((kbit * 1000) / 8) * ((end - start) / 1000) * 1.1 + BURST_BYTES) {
    reasons.push(`slow up: more than ${kbit} kbit/s came through`);
  }
  return reasons;
}
