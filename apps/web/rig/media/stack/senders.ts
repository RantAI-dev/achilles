import type { ContainerSpec } from './docker.ts';
import type { ServerKeys } from './recipe.ts';

/** Image used to publish many real tracks without starting a browser per publisher. */
export const SENDERS_IMAGE = 'livekit/livekit-cli:v2.20.1';

/** Container spec for `livekit-cli load-test` inside the closed run network. */
export function sendersContainer(given: {
  part: string;
  ip: string;
  serverUrl: string;
  keys: ServerKeys;
  room: string;
  count: number;
  cores?: string;
}): ContainerSpec {
  return {
    part: given.part,
    image: SENDERS_IMAGE,
    command: [
      'load-test',
      '--room', given.room,
      '--audio-publishers', String(given.count),
      '--num-per-second', '50',
      '--identity-prefix', 'load-',
      '--no-simulcast',
      '--duration', '3m',
      '--yes',
    ],
    net: { ip: given.ip },
    memory: '1g',
    cpus: 2,
    pids: 512,
    cores: given.cores,
    env: {
      LIVEKIT_URL: given.serverUrl,
      LIVEKIT_API_KEY: given.keys.key,
      LIVEKIT_API_SECRET: given.keys.secret,
    },
  };
}
