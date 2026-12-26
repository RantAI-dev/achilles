/** Docker and host-proc helpers for soak runs, extending `dockerFor` with log caps and timeouts. */
import { readdirSync, readFileSync, statfsSync } from 'node:fs';
import { dockerFor, LABEL, runArgs, spawnWithTimeout, type ContainerSpec, type Docker } from '../stack/docker.ts';
import { parseCpuStat, type CpuUse } from '../stack/stack.ts';

export { spawnWithTimeout };

const MB = 1024 * 1024;
const GB = 1024 * MB;
const LOG_CAP_ARGS = ['--log-opt', 'max-size=10m', '--log-opt', 'max-file=2'] as const;

/** Adds log size caps so an 8-hour run cannot fill the disk with container stdout/stderr. */
export function soakRunArgs(run: string, spec: ContainerSpec): string[] {
  const args = runArgs(run, spec);
  args.splice(2, 0, ...LOG_CAP_ARGS);
  return args;
}

/** Time limits per Docker subcommand so teardown and `close()` can never hang. */
export function dockerTimeoutMs(args: readonly string[]): number {
  const cmd = args[0] ?? '';
  if (cmd === 'inspect' || cmd === 'ps' || cmd === 'exec' || cmd === 'info') return 10_000;
  if (cmd === 'logs' && args.includes('--since')) return 10_000;
  if (cmd === 'stop') {
    const tIdx = args.indexOf('-t');
    const sec = tIdx >= 0 ? Number(args[tIdx + 1]) : 10;
    return (Number.isFinite(sec) && sec > 0 ? sec + 15 : 25) * 1000;
  }
  return 60_000;
}

const runDocker = (args: string[], timeoutMs = dockerTimeoutMs(args)) => spawnWithTimeout('docker', args, timeoutMs);

export function cgroupDirOf(procCgroup: string): string | null {
  const group = /^0::(\/.+)$/m.exec(procCgroup)?.[1];
  return group && group !== '/' ? `/sys/fs/cgroup${group}` : null;
}

export function parseMemoryStatFile(text: string): number | null {
  const match = /^file (\d+)$/m.exec(text);
  return match ? Number(match[1]) : null;
}

export function parseThreads(statusText: string): number | null {
  const match = /^Threads:\s+(\d+)$/m.exec(statusText);
  return match ? Number(match[1]) : null;
}

export function readCgroupMemory(dir: string): { memoryBytes: number; fileCacheBytes: number; workingSetBytes: number } | null {
  try {
    const memoryBytes = Number(readFileSync(`${dir}/memory.current`, 'utf8').trim());
    const fileCacheBytes = parseMemoryStatFile(readFileSync(`${dir}/memory.stat`, 'utf8')) ?? 0;
    if (!Number.isFinite(memoryBytes)) return null;
    return { memoryBytes, fileCacheBytes, workingSetBytes: Math.max(0, memoryBytes - fileCacheBytes) };
  } catch {
    return null;
  }
}

export function readCgroupCpu(dir: string): CpuUse | null {
  try {
    return parseCpuStat(readFileSync(`${dir}/cpu.stat`, 'utf8'));
  } catch {
    return null;
  }
}

export function freeDiskGb(path: string): number {
  const stats = statfsSync(path);
  return Number(((stats.bavail * stats.bsize) / GB).toFixed(2));
}

export interface SoakDocker extends Docker {
  startCapped(spec: ContainerSpec): Promise<void>;
  stop(part: string, seconds?: number): Promise<void>;
  kill(part: string, signal?: string): Promise<void>;
  rm(part: string): Promise<void>;
  /** Starts a container that has exited, with the same settings. */
  restart(part: string): Promise<void>;
  disconnect(part: string): Promise<void>;
  connect(part: string, ip: string): Promise<void>;
  listParts(): Promise<string[]>;
  dockerRootDir(): Promise<string | null>;
  tailLogs(part: string, sinceIso: string, timestamps?: boolean): Promise<string>;
  readOpenFiles(part: string, pid: number): Promise<number | null>;
  readContainerMetrics(part: string): Promise<{
    pid: number | null;
    running: boolean | null;
    restarts: number | null;
    memoryBytes: number | null;
    fileCacheBytes: number | null;
    workingSetBytes: number | null;
    cpuMs: number | null;
    cpuPeriods: number | null;
    cpuThrottled: number | null;
    threads: number | null;
  }>;
}

export function createSoakDocker(run: string, exec: typeof runDocker = runDocker): SoakDocker {
  const base = dockerFor(run, { extraRunArgs: LOG_CAP_ARGS, timeoutMs: dockerTimeoutMs });
  const nameOf = (part: string) => `${run}-${part}`;

  return {
    ...base,
    startCapped: async (spec) => {
      await base.start(spec);
    },
    stop: async (part, seconds = 5) => {
      await base.call(['stop', '-t', String(seconds), nameOf(part)], true).catch(() => {});
    },
    kill: async (part, signal = 'SIGKILL') => {
      await base.call(['kill', '-s', signal, nameOf(part)], true).catch(() => {});
    },
    rm: async (part) => {
      await base.call(['rm', '-fv', nameOf(part)], true).catch(() => {});
    },
    restart: async (part) => {
      await base.call(['start', nameOf(part)]);
    },
    disconnect: async (part) => {
      await base.call(['network', 'disconnect', '-f', run, nameOf(part)]);
    },
    connect: async (part, ip) => {
      await base.call(['network', 'connect', '--ip', ip, run, nameOf(part)]);
    },
    listParts: async () => {
      const res = await runDocker(['ps', '--format', '{{.Names}}', '--filter', `label=${LABEL}=${run}`]);
      return res.out.split('\n').filter((n) => n.startsWith(`${run}-`)).map((n) => n.slice(run.length + 1));
    },
    dockerRootDir: async () => {
      const res = await runDocker(['info', '--format', '{{.DockerRootDir}}']);
      if (res.code !== 0) return null;
      const dir = res.out.trim();
      return dir || null;
    },
    tailLogs: async (part, sinceIso, timestamps = false) => {
      const args = timestamps
        ? ['logs', '-t', '--since', sinceIso, nameOf(part)]
        : ['logs', '--since', sinceIso, nameOf(part)];
      const result = await exec(args);
      // What docker says about its own failure is no log of the container, and reads like a log without a panic.
      if (result.code !== 0) throw new Error(`docker logs of ${part} ended with code ${result.code}`);
      return result.out + result.err;
    },
    async readOpenFiles(part, pid) {
      try {
        return readdirSync(`/proc/${pid}/fd`).length;
      } catch {
        // Container PIDs may belong to another uid; ask docker exec inside its own namespace.
        try {
          const res = await runDocker(['exec', nameOf(part), 'sh', '-c', 'ls -1 /proc/1/fd 2>/dev/null | wc -l']);
          if (res.code !== 0) return null;
          const count = Number(res.out.trim());
          return Number.isFinite(count) && count >= 0 ? count : null;
        } catch {
          return null;
        }
      }
    },
    async readContainerMetrics(part) {
      try {
        const raw = await base.call(['inspect', '--format', '{{.State.Pid}}|{{.State.Running}}|{{.RestartCount}}', nameOf(part)], true);
        const [pidStr, runStr, restStr] = raw.trim().split('|');
        const pid = Number(pidStr);
        const running = runStr === 'true';
        const restarts = Number(restStr);
        const validPid = Number.isFinite(pid) && pid > 0 ? pid : null;
        if (!validPid) {
          return {
            pid: null, running, restarts: Number.isFinite(restarts) ? restarts : null,
            memoryBytes: null, fileCacheBytes: null, workingSetBytes: null,
            cpuMs: null, cpuPeriods: null, cpuThrottled: null, threads: null,
          };
        }
        const cgroup = cgroupDirOf(readFileSync(`/proc/${validPid}/cgroup`, 'utf8'));
        const mem = cgroup ? readCgroupMemory(cgroup) : null;
        const cpu = cgroup ? readCgroupCpu(cgroup) : null;
        let threads: number | null = null;
        try {
          threads = parseThreads(readFileSync(`/proc/${validPid}/status`, 'utf8'));
        } catch {
          threads = null;
        }
        return {
          pid: validPid,
          running,
          restarts: Number.isFinite(restarts) ? restarts : null,
          memoryBytes: mem?.memoryBytes ?? null,
          fileCacheBytes: mem?.fileCacheBytes ?? null,
          workingSetBytes: mem?.workingSetBytes ?? null,
          cpuMs: cpu?.usedMs ?? null,
          cpuPeriods: cpu?.periods ?? null,
          cpuThrottled: cpu?.throttled ?? null,
          threads,
        };
      } catch {
        return {
          pid: null, running: null, restarts: null,
          memoryBytes: null, fileCacheBytes: null, workingSetBytes: null,
          cpuMs: null, cpuPeriods: null, cpuThrottled: null, threads: null,
        };
      }
    },
  };
}
