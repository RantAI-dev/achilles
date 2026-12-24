/** Made-up runs and sessions, so that no test needs a browser or a server. */
import type { ServerRecipe } from '../../types';
import type { Measured, RunResult, ServerUse } from '../oneRun';
import type { Machine } from '../session';

export const recipe = (name: string): ServerRecipe => ({
  name,
  image: `${name}:1`,
  command: ['go'],
  config: '{key}: {secret}',
  memory: '1g',
});

export const who = 'ana sees ben';

export const value = (label: string, metric: Measured['metric'], v: Measured['value']): Measured => ({
  label,
  who,
  metric,
  value: v,
});

/** A server that used 10 s of CPU in a run of 2 minutes, on one core. */
export const use = (more: Partial<ServerUse>): ServerUse => ({
  cpuSeconds: 10,
  throttledShare: 0,
  seconds: 120,
  share: 10 / 120,
  busiest: { label: 'rate400', share: 0.1 },
  ...more,
});

export function result(values: Measured[] = [], more: Partial<RunResult> = {}): RunResult {
  return {
    valid: true,
    reasons: [],
    values,
    people: 3,
    size: '640x360',
    containers: { ana: { cpuSeconds: 30, throttledShare: 0 } },
    intrusions: [],
    versions: { server: null, browser: 'Chrome 154', client: null },
    failed: null,
    serverStarted: true,
    loopbackMs: 40,
    ...more,
  };
}

/** Says stop as soon as `stop` was called. */
export function machine(): Machine & { stop(): void } {
  let stopped = false;
  return {
    load: () => ({ load: 1.5, freeMemoryMb: 4000 }),
    stopped: () => stopped,
    stop: () => {
      stopped = true;
    },
  };
}
