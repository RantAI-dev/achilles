/** Takes one 10-second snapshot of machine, server, container totals, and RoomService API state. */
import { appendFileSync } from 'node:fs';
import { freemem, loadavg } from 'node:os';
import { join } from 'node:path';
import type { Host } from '../cases/host.ts';
import { redact } from '../driver/redact.ts';
import type { CalmWatcher } from './calm.ts';
import { freeDiskGb, type SoakDocker } from './docker.ts';
import type { ListedRoom, Sample, ServerSample } from './types.ts';

const PANIC_RE = /\b(panic:|panicked at|fatal error:|runtime error:|SIGSEGV|SIGABRT)\b/i;

export interface SamplerState {
  overloadOn: boolean;
  resting: boolean;
  calmReloading: string | null;
  officeCut: string | null;
  expectedPeopleByRoom: Record<string, number>;
  joinsSinceStart: number;
  returnsSinceStart: number;
}

export function createSampler(given: {
  outDir: string;
  docker: SoakDocker;
  host: Host;
  calm: CalmWatcher;
  secrets?: readonly string[];
  getState: () => SamplerState;
}) {
  const samplesPath = join(given.outDir, 'samples.ndjson');
  let lastPanicCheckIso = new Date().toISOString();
  let panicLines = 0;
  let firstPanicAt: number | undefined;
  let firstPanicText: string | undefined;

  async function scanPanics(now: number) {
    try {
      const text = await given.docker.tailLogs('server', lastPanicCheckIso);
      lastPanicCheckIso = new Date(now).toISOString();
      for (const line of text.split('\n')) {
        if (!PANIC_RE.test(line)) continue;
        panicLines++;
        if (firstPanicAt === undefined) {
          firstPanicAt = now;
          firstPanicText = redact(line.trim().slice(0, 160), given.secrets);
        }
      }
    } catch {
      // Server may have exited; inspect will report running=false.
    }
  }

  return async function takeSample(): Promise<Sample> {
    const now = Date.now();
    await scanPanics(now);

    const serverMeta = await given.docker.readContainerMetrics('server');
    const openFiles = serverMeta.pid !== null ? await given.docker.readOpenFiles('server', serverMeta.pid) : null;
    const server: ServerSample = {
      ...serverMeta,
      openFiles,
      panicLines,
      ...(firstPanicAt !== undefined ? { firstPanicAt, firstPanicText } : {}),
    };

    const parts = await given.docker.listParts();
    let totalMemBytes = 0;
    let totalCpuMs = 0;
    let memCount = 0;
    let cpuCount = 0;
    for (const part of parts) {
      const m = part === 'server' ? serverMeta : await given.docker.readContainerMetrics(part);
      if (m.workingSetBytes !== null) {
        totalMemBytes += m.workingSetBytes;
        memCount++;
      }
      if (m.cpuMs !== null) {
        totalCpuMs += m.cpuMs;
        cpuCount++;
      }
    }

    let apiRooms: ListedRoom[] | null = null;
    let apiError: string | undefined;
    try {
      const sizes = await given.host.roomSizes();
      apiRooms = sizes.map(({ name, people }) => ({ name, people }));
    } catch (error) {
      apiError = String(error).slice(0, 200);
    }

    const state = given.getState();
    const calmCounters = given.calm.drainCounters();
    const sample: Sample = {
      t: now,
      phase: {
        overloadOn: state.overloadOn,
        resting: state.resting,
        calmReloading: state.calmReloading,
        officeCut: state.officeCut,
      },
      load1: Number(loadavg()[0]!.toFixed(2)),
      freeMemoryMb: Math.round(freemem() / (1024 * 1024)),
      freeDiskGb: freeDiskGb(given.outDir),
      totalContainerMemoryMb: memCount > 0 ? Math.round(totalMemBytes / (1024 * 1024)) : null,
      totalContainerCpuMs: cpuCount > 0 ? Math.round(totalCpuMs) : null,
      server,
      apiRooms,
      ...(apiError ? { apiError } : {}),
      expectedRooms: Object.keys(state.expectedPeopleByRoom).filter((k) => state.expectedPeopleByRoom[k]! > 0),
      expectedPeopleByRoom: { ...state.expectedPeopleByRoom },
      joinsSinceStart: state.joinsSinceStart,
      returnsSinceStart: state.returnsSinceStart,
      calm: {
        disconnects: calmCounters.disconnects,
        reconnects: calmCounters.reconnects,
        reloadActive: state.calmReloading !== null,
      },
    };
    appendFileSync(samplesPath, `${JSON.stringify(sample)}\n`);
    return sample;
  };
}
