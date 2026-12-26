/** Treats negative or non-finite readings as null so bad values can never pass a row. */
import type { Act, CalmMinute, Sample } from './types.ts';

export const nonNeg = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

export const posInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 1 ? value : null;

export function sanitizeSample(s: Sample): Sample {
  const cleanThrottle: Record<string, number> = {};
  for (const [k, v] of Object.entries(s.throttledByContainer ?? {})) {
    const ok = nonNeg(v);
    if (ok !== null) cleanThrottle[k] = ok;
  }
  return {
    ...s,
    totalContainerMemoryMb: nonNeg(s.totalContainerMemoryMb),
    totalContainerCpuMs: nonNeg(s.totalContainerCpuMs),
    browserThrottledShare: nonNeg(s.browserThrottledShare),
    browserMemoryBytes: nonNeg(s.browserMemoryBytes),
    serverThrottledShare: nonNeg(s.serverThrottledShare),
    throttledByContainer: cleanThrottle,
    server: {
      ...s.server,
      memoryBytes: nonNeg(s.server.memoryBytes),
      fileCacheBytes: nonNeg(s.server.fileCacheBytes),
      workingSetBytes: nonNeg(s.server.workingSetBytes),
      cpuMs: nonNeg(s.server.cpuMs),
      openFiles: nonNeg(s.server.openFiles),
      threads: nonNeg(s.server.threads),
      pid: posInt(s.server.pid),
      restarts: nonNeg(s.server.restarts),
      running: typeof s.server.running === 'boolean' ? s.server.running : null,
      panicLines: nonNeg(s.server.panicLines),
      // A folder from before has no such time. A bad one counts as a log that was never read.
      ...(s.server.panicsReadTo !== undefined ? { panicsReadTo: nonNeg(s.server.panicsReadTo) ?? 0 } : {}),
    },
    apiRooms:
      !Array.isArray(s.apiRooms) ||
      s.apiRooms.some((r) => typeof r !== 'object' || r === null || typeof r.name !== 'string' || nonNeg(r.people) === null)
        ? null
        : s.apiRooms.map((r) => ({ ...r, people: nonNeg(r.people)! })),
    calm: {
      ...s.calm,
      disconnects: nonNeg(s.calm.disconnects),
      reconnects: nonNeg(s.calm.reconnects),
    },
  };
}

export function sanitizeCalmMinute(m: CalmMinute): CalmMinute {
  return {
    ...m,
    browserThrottledShare: nonNeg(m.browserThrottledShare),
    frozenMs: nonNeg(m.frozenMs),
    soundGoneMs: nonNeg(m.soundGoneMs),
    disconnects: nonNeg(m.disconnects),
    reconnects: nonNeg(m.reconnects),
    ways: m.ways?.map((w) => ({
      ...w,
      frozenMs: nonNeg(w.frozenMs),
      soundGoneMs: nonNeg(w.soundGoneMs),
      soundJudgedMs: nonNeg(w.soundJudgedMs) ?? undefined,
      picturesPerSecond: nonNeg(w.picturesPerSecond) ?? 0,
    })),
  };
}

export function sanitizeAct(a: Act): Act {
  if (!a.detail) return a.people === undefined ? a : { ...a, people: nonNeg(a.people) ?? undefined };
  const detail = { ...a.detail };
  for (const key of ['droppedUp', 'droppedDown', 'sentUp', 'sentDown'] as const) {
    if (key in detail) detail[key] = nonNeg(detail[key]);
  }
  return { ...a, ...(a.people !== undefined ? { people: nonNeg(a.people) ?? undefined } : {}), detail };
}
