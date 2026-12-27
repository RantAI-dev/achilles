import { closeSync, existsSync, openSync, readSync } from 'node:fs';

/** Reads the whole lines that were added to a file since the last call. The file may not exist yet. */
export function lineTail(path: string): () => string[] {
  let offset = 0;
  let rest = Buffer.alloc(0);
  return () => {
    if (!existsSync(path)) return [];
    const file = openSync(path, 'r');
    try {
      const chunk = Buffer.alloc(65_536);
      for (let size; (size = readSync(file, chunk, 0, chunk.length, offset)) > 0; offset += size) {
        rest = Buffer.concat([rest, chunk.subarray(0, size)]);
      }
    } finally {
      closeSync(file);
    }
    // Cut at the last line break in bytes: a letter of several bytes may be written in two halves.
    const end = rest.lastIndexOf(10) + 1;
    const lines = rest.subarray(0, end).toString('utf8').split('\n').filter(Boolean);
    rest = rest.subarray(end);
    return lines;
  };
}
