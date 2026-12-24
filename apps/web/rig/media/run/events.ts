import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RigEvent } from '../types.ts';

/** All events a run has written so far. The last line may still be on its way to the disk. */
export function readEvents(out: string): RigEvent[] {
  const path = join(out, 'events.ndjson');
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').split('\n');
  return lines.slice(0, -1).filter(Boolean).map((line) => JSON.parse(line) as RigEvent);
}
