/** Who runs on which cores of a stack. */

/** CPUs of a server that shares its cores, because the stack was given none. */
const SHARED_CPUS = 2;

/** `0-2,5` as `[0, 1, 2, 5]`. */
function listOf(cores: string): number[] {
  if (!/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(cores)) throw new Error(`not a set of cores: ${cores}`);
  const all = cores.split(',').flatMap((part) => {
    const [first, last = first] = part.split('-').map(Number) as [number, number?];
    return Array.from({ length: last - first + 1 }, (_, i) => first + i);
  });
  return [...new Set(all)].sort((a, b) => a - b);
}

/** One CPU for each core of the set, and `unpinned` without a set. */
export const cpusOfSet = (cores: string | undefined, unpinned: number): number =>
  cores === undefined ? unpinned : listOf(cores).length;

export interface Split {
  /** As docker writes them, and absent when nothing is pinned. */
  server?: string;
  others?: string;
  /** CPUs the server may use. */
  serverCpus: number;
}

/**
 * The last cores belong to the server alone. The browsers, the page server and the shaping share the
 * others, so that a server that wants more than its part does not take it from the browsers.
 */
export function splitCores(cores: string | undefined, forServer = 1): Split {
  if (cores === undefined) return { serverCpus: SHARED_CPUS };
  const all = listOf(cores);
  if (all.length <= forServer) throw new Error(`the cores ${cores} leave none for the browsers when the server has ${forServer}`);
  return { server: all.slice(-forServer).join(','), others: all.slice(0, -forServer).join(','), serverCpus: forServer };
}
