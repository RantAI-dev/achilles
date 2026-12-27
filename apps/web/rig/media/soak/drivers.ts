/** Container drivers for overload, churn, and office-loss workloads using `livekit/livekit-cli`. */
import type { ContainerSpec } from '../stack/docker.ts';
import type { ServerKeys } from '../stack/recipe.ts';
import type { Shaper } from '../stack/shaper.ts';
import type { SoakDocker } from './docker.ts';
import type { PlannedChurn } from './types.ts';

export const LK_CLI_IMAGE = 'livekit/livekit-cli:v2.20.1';
const SIGNAL_PORT = 7880;

export const OVERLOAD_SPEC = { videoPubs: 3, audioPubs: 3, subs: 4 } as const;
export const OFFICE_SPEC = { videoPubs: 5, audioPubs: 5, subs: 10 } as const;
export const CHURN_SPEC = { videoPubs: 1, audioPubs: 1, subs: 1 } as const;

/** `lk load-test` pairs each video and audio publisher index into one participant (`pub_0`). */
export function lkPeopleCount(videoPubs: number, audioPubs: number, subs: number): number {
  return Math.max(videoPubs, audioPubs) + subs;
}

/** Keeps `lk` running past cut/return waits so containers do not exit before teardown. */
export function churnDurationSec(c: Pick<PlannedChurn, 'startMs' | 'endMs' | 'mode' | 'returns' | 'returnAfterMs'>): number {
  const staySec = Math.ceil((c.endMs - c.startMs) / 1000);
  if (c.mode === 'cut' && !c.returns) return staySec + 120;
  if (c.mode === 'cut' && c.returns) return staySec + Math.ceil(c.returnAfterMs / 1000) + 30;
  return staySec + 15;
}

export function lkSpec(given: {
  part: string;
  room: string;
  identityPrefix: string;
  serverIp: string;
  keys: ServerKeys;
  net: { ip: string } | { shareWith: string };
  videoPubs: number;
  audioPubs: number;
  subs: number;
  durationSec: number;
  memory: string;
  cpus: number;
  pids: number;
  cores?: string;
}): ContainerSpec {
  return {
    part: given.part,
    image: LK_CLI_IMAGE,
    command: [
      'load-test',
      '--room', given.room,
      '--identity-prefix', given.identityPrefix,
      '--video-publishers', String(given.videoPubs),
      '--audio-publishers', String(given.audioPubs),
      '--subscribers', String(given.subs),
      '--video-resolution', 'low',
      '--video-codec', 'vp8',
      '--layout', '3x3',
      '--num-per-second', '5',
      '--duration', `${Math.max(10, Math.round(given.durationSec))}s`,
    ],
    net: given.net,
    memory: given.memory,
    cpus: given.cpus,
    pids: given.pids,
    cores: given.cores,
    // Credentials are passed only via environment variables, never on the command line.
    env: {
      LIVEKIT_URL: `http://${given.serverIp}:${SIGNAL_PORT}`,
      LIVEKIT_API_KEY: given.keys.key,
      LIVEKIT_API_SECRET: given.keys.secret,
    },
  };
}

export function overloadHostSpec(ip: string, cores?: string): ContainerSpec {
  return {
    part: 'overload-host',
    image: 'debian:trixie-slim',
    entrypoint: 'sleep',
    command: ['infinity'],
    net: { ip },
    memory: '16m',
    cpus: 0.1,
    pids: 16,
    cores,
  };
}

export class IpPool {
  private readonly used = new Set<string>();
  private nextHost = 50;
  constructor(private readonly prefix: string) {}
  take(): string {
    for (let i = 0; i < 180; i++) {
      const host = 50 + ((this.nextHost - 50 + i) % 180);
      const ip = `${this.prefix}.${host}`;
      if (!this.used.has(ip)) {
        this.used.add(ip);
        this.nextHost = host + 1;
        return ip;
      }
    }
    throw new Error('no free churn IP in subnet');
  }
  release(ip: string) {
    this.used.delete(ip);
  }
}

export interface OverloadDrops {
  droppedUp: number | null;
  droppedDown: number | null;
  sentUp: number | null;
  sentDown: number | null;
}

export interface OverloadController {
  start(durationSec: number): Promise<void>;
  stop(): Promise<OverloadDrops>;
  readonly people: number;
}

export function createOverloadController(given: {
  docker: SoakDocker;
  shaper: Shaper;
  serverIp: string;
  keys: ServerKeys;
  cores?: string;
}): OverloadController {
  let endShape: (() => Promise<import('../types.ts').StepMark>) | null = null;
  let running = false;
  const people = lkPeopleCount(OVERLOAD_SPEC.videoPubs, OVERLOAD_SPEC.audioPubs, OVERLOAD_SPEC.subs);
  return {
    people,
    async start(durationSec) {
      if (running) return;
      running = true;
      let shapeEnd: (() => Promise<import('../types.ts').StepMark>) | null = null;
      try {
        shapeEnd = await given.shaper.begin('rate400');
        await given.docker.startCapped(
          lkSpec({
            part: 'overload',
            room: 'overload',
            identityPrefix: 'ov',
            serverIp: given.serverIp,
            keys: given.keys,
            net: { shareWith: 'overload-host' },
            ...OVERLOAD_SPEC,
            durationSec,
            memory: '192m',
            cpus: 0.5,
            pids: 160,
            cores: given.cores,
          }),
        );
        endShape = shapeEnd;
      } catch (err) {
        running = false;
        endShape = null;
        await given.docker.rm('overload').catch(() => {});
        if (shapeEnd) await shapeEnd().catch(() => {});
        throw err;
      }
    },
    async stop() {
      const empty: OverloadDrops = { droppedUp: null, droppedDown: null, sentUp: null, sentDown: null };
      if (!running) return empty;
      running = false;
      await given.docker.stop('overload', 5);
      await given.docker.rm('overload');
      if (!endShape) return empty;
      const fn = endShape;
      endShape = null;
      const mark = await fn().catch(() => null);
      if (!mark?.shaped) return empty;
      return {
        droppedUp: mark.shaped.up.droppedPackets,
        droppedDown: mark.shaped.down.droppedPackets,
        sentUp: mark.shaped.up.sentPackets,
        sentDown: mark.shaped.down.sentPackets,
      };
    },
  };
}
