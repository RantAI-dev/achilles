/** The memory of the one browser container, whose page of the calm room lives for hours. */
import type { Act, Sample } from './types.ts';

export const BROWSER_MEMORY = '1216m';
const MB = 1024 * 1024;

export interface BrowserMemory {
  firstMb: number;
  highestMb: number;
  lastMb: number;
}

export function browserMemoryOf(samples: readonly Sample[]): BrowserMemory | null {
  const read = samples.flatMap((s) => (typeof s.browserMemoryBytes === 'number' ? [Math.round(s.browserMemoryBytes / MB)] : []));
  return read.length > 0 ? { firstMb: read[0]!, highestMb: Math.max(...read), lastMb: read.at(-1)! } : null;
}

/** Asked before the containers go: a browser that was killed for memory says nothing about the server. */
export async function noteBrowserMemory(
  inspect: (part: string, format: string) => Promise<string>,
  part: string,
  writeAct: (act: Omit<Act, 't'>) => void,
): Promise<void> {
  const killed = await inspect(part, '{{.State.OOMKilled}}').catch(() => 'unknown');
  if (killed !== 'true') return;
  writeAct({ kind: 'rig-fault', detail: { reason: 'the browser container ran out of memory', browserMemory: true } });
}
