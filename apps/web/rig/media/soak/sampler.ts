/** Takes one 10-second snapshot of machine, server, container totals, and RoomService API state. */
import { appendFileSync } from 'node:fs';
import { freemem, loadavg } from 'node:os';
import { join } from 'node:path';
import type { Host } from '../cases/host.ts';
import { redact } from '../driver/redact.ts';
import type { CalmWatcher } from './calm.ts';
import { createSoakClock, type SoakClock } from './clock.ts';
import { freeDiskGb, type SoakDocker } from './docker.ts';
import type { Act, ListedRoom, Sample, ServerSample } from './types.ts';

const PANIC_RE = /(?:\b(?:panic|fatal error|runtime error):|\b(?:panicked at|SIGSEGV|SIGABRT)\b)/i;
const DOCKER_TS_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\s+(.*)$/;
const PANIC_OVERLAP_MS = 60_000;

function splitDockerTimestamp(line: string): { stamp: string; body: string } {
  const m = DOCKER_TS_RE.exec(line);
  return m ? { stamp: m[1]!, body: m[2]! } : { stamp: '', body: line };
}

export interface SamplerState {
  overloadOn: boolean;
  resting: boolean;
  calmReloading: string | null;
  /** People whose page did not come back from a reload. */
  calmGone?: string[];
  officeCut: string | null;
  expectedPeopleByRoom: Record<string, number>;
  joinsSinceStart: number;
  returnsSinceStart: number;
}

export function createSampler(given: {
  outDir: string;
  dockerRoot?: string | null;
  docker: SoakDocker;
  host: Host;
  calm: CalmWatcher;
  clock?: SoakClock;
  writeAct?: (act: Omit<Act, 't'> & { t?: number }) => void;
  browserPart?: string;
  secrets?: readonly string[];
  getState: () => SamplerState;
}) {
  const samplesPath = join(given.outDir, 'samples.ndjson');
  const browserPart = given.browserPart ?? 'ana';
  const clock = given.clock ?? createSoakClock();
  const prevCpu = new Map<string, { periods: number; throttled: number }>();
  let lastPanicCheck = clock.now();
  let lastSampleAt = lastPanicCheck;
  let lastWallOffset = clock.wallOffset();
  let minOffsetSinceRead = lastWallOffset;
  const countedPanics = new Set<string>();
  let panicLines = 0;
  let firstPanicAt: number | undefined;
  let firstPanicText: string | undefined;

  const throttledShareOf = (part: string, periods: number | null, throttled: number | null): number | null => {
    if (periods === null || throttled === null) return null;
    const prev = prevCpu.get(part);
    prevCpu.set(part, { periods, throttled });
    const dPeriods = prev ? periods - prev.periods : periods;
    const dThrottled = prev ? throttled - prev.throttled : throttled;
    if (dPeriods <= 0) return null;
    return Number((Math.max(0, dThrottled) / dPeriods).toFixed(4));
  };

  async function scanPanics(now: number, offset: number) {
    minOffsetSinceRead = Math.min(minOffsetSinceRead, offset);
    const sinceIso = new Date(lastPanicCheck + minOffsetSinceRead - PANIC_OVERLAP_MS).toISOString();
    try {
      // `docker logs -t --since` reads the daemon's wall clock; use the lowest offset since the last working read minus 60 s overlap.
      const text = await given.docker.tailLogs('server', sinceIso, true);
      lastPanicCheck = now;
      minOffsetSinceRead = Math.min(offset, clock.wallOffset());
      for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        const { stamp, body } = splitDockerTimestamp(line);
        if (!PANIC_RE.test(body)) continue;
        const key = `${stamp}\0${body}`;
        if (countedPanics.has(key)) continue;
        countedPanics.add(key);
        panicLines++;
        if (firstPanicAt === undefined) {
          firstPanicAt = now;
          // Cut after, or a token that lies across the cut is no longer known as one.
          firstPanicText = redact(body, given.secrets).slice(0, 160);
        }
      }
    } catch {
      // Keep lastPanicCheck and minOffsetSinceRead so the next working read covers this window.
    }
  }

  return async function takeSample(): Promise<Sample> {
    const now = clock.now();
    const offset = clock.wallOffset();
    if (Math.abs(offset - lastWallOffset) > 200) {
      given.writeAct?.({
        t: now,
        kind: 'clock-step',
        detail: { deltaMs: Math.round(offset - lastWallOffset), from: lastSampleAt, to: now },
      });
    }
    lastWallOffset = offset;
    lastSampleAt = now;
    // Snapshot expected state at the sample timestamp before async Docker/API calls.
    const rawState = given.getState();
    const state: SamplerState = { ...rawState, expectedPeopleByRoom: { ...rawState.expectedPeopleByRoom } };
    await scanPanics(now, offset);

    const emptyMetrics = {
      pid: null, running: null, restarts: null,
      memoryBytes: null, fileCacheBytes: null, workingSetBytes: null,
      cpuMs: null, cpuPeriods: null, cpuThrottled: null, threads: null,
    };
    const serverMeta = await given.docker.readContainerMetrics('server').catch(() => emptyMetrics);
    const openFiles = serverMeta.pid !== null ? await given.docker.readOpenFiles('server', serverMeta.pid).catch(() => null) : null;
    const server: ServerSample = {
      ...serverMeta,
      openFiles,
      panicLines,
      panicsReadTo: lastPanicCheck,
      ...(firstPanicAt !== undefined ? { firstPanicAt, firstPanicText } : {}),
    };

    const parts = await given.docker.listParts().catch(() => null);
    const throttledByContainer: Record<string, number> = {};
    let totalMemBytes = 0;
    let totalCpuMs = 0;
    let memCount = 0;
    let cpuCount = 0;
    let browserMemoryBytes: number | null = null;
    let endsMemoryBytes: number | null = null;
    let endsCpuMs: number | null = null;
    for (const part of parts ?? []) {
      const m = part === 'server' ? serverMeta : await given.docker.readContainerMetrics(part).catch(() => null);
      if (!m) continue;
      if (part === browserPart) browserMemoryBytes = m.workingSetBytes;
      if (part === 'ends') {
        endsMemoryBytes = m.workingSetBytes;
        endsCpuMs = m.cpuMs;
      }
      if (m.workingSetBytes !== null) {
        totalMemBytes += m.workingSetBytes;
        memCount++;
      }
      if (m.cpuMs !== null) {
        totalCpuMs += m.cpuMs;
        cpuCount++;
      }
      const share = throttledShareOf(part, m.cpuPeriods, m.cpuThrottled);
      if (share !== null) throttledByContainer[part] = share;
    }
    let dockerFreeDiskGb: number | null = null;
    if (given.dockerRoot) {
      try {
        dockerFreeDiskGb = freeDiskGb(given.dockerRoot);
      } catch {
        dockerFreeDiskGb = null;
      }
    }

    let apiRooms: ListedRoom[] | null = null;
    let apiError: string | undefined;
    // Re-snapshot expected state immediately around the room-list call so concurrent acts do not race.
    const apiFrom = clock.now();
    const apiRawState = given.getState();
    const expectedAtApi = { ...apiRawState.expectedPeopleByRoom };
    try {
      const sizes = await given.host.roomSizes();
      apiRooms = sizes.map(({ name, people }) => ({ name, people }));
    } catch (error) {
      apiError = String(error).slice(0, 200);
    }
    const apiTo = clock.now();

    const calmCounters = given.calm.drainCounters();
    const sample: Sample = {
      t: now,
      wallOffsetMs: offset,
      phase: {
        overloadOn: state.overloadOn,
        resting: state.resting,
        calmReloading: state.calmReloading,
        officeCut: state.officeCut,
      },
      load1: Number(loadavg()[0]!.toFixed(2)),
      freeMemoryMb: Math.round(freemem() / (1024 * 1024)),
      freeDiskGb: freeDiskGb(given.outDir),
      dockerFreeDiskGb,
      totalContainerMemoryMb: memCount > 0 ? Math.round(totalMemBytes / (1024 * 1024)) : null,
      totalContainerCpuMs: cpuCount > 0 ? Math.round(totalCpuMs) : null,
      browserThrottledShare: throttledByContainer[browserPart] ?? null,
      browserMemoryBytes,
      ...(endsMemoryBytes !== null ? { endsMemoryBytes } : {}),
      ...(endsCpuMs !== null ? { endsCpuMs } : {}),
      serverThrottledShare: throttledByContainer.server ?? null,
      throttledByContainer,
      server,
      apiFrom,
      apiTo,
      apiRooms,
      ...(apiError ? { apiError } : {}),
      expectedRooms: Object.keys(expectedAtApi).filter((k) => expectedAtApi[k]! > 0),
      expectedPeopleByRoom: expectedAtApi,
      joinsSinceStart: state.joinsSinceStart,
      returnsSinceStart: state.returnsSinceStart,
      calm: {
        ...calmCounters,
        reloadActive: state.calmReloading !== null,
      },
    };
    appendFileSync(samplesPath, `${JSON.stringify(sample)}\n`);
    return sample;
  };
}
