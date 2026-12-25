/** Docker and host-proc helpers for soak runs, wrapping the rig's container runner with log caps. */
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, statfsSync } from 'node:fs';
import { LABEL, runArgs, type ContainerSpec, type Docker } from '../stack/docker.ts';
import { parseCpuStat, type CpuUse } from '../stack/stack.ts';

const MB = 1024 * 1024;
const GB = 1024 * MB;

/** Adds log size caps so an 8-hour run cannot fill the disk with container stdout/stderr. */
export function soakRunArgs(run: string, spec: ContainerSpec): string[] {
  const args = runArgs(run, spec);
  args.splice(2, 0, '--log-opt', 'max-size=10m', '--log-opt', 'max-file=2');
  return args;
}

interface ExecResult {
  code: number;
  out: string;
  err: string;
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

export function spawnWithTimeout(bin: string, args: string[], timeoutMs: number): Promise<ExecResult> {
  return new Promise((done, fail) => {
    const child = spawn(bin, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // already exited
          }
        }
      }
      finish(() => fail(new Error(`${bin} ${args[0] ?? ''} timed out after ${timeoutMs / 1000} s`)));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', (error) => finish(() => fail(error)));
    child.on('close', (code) =>
      finish(() => done({ code: code ?? 1, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() })),
    );
  });
}

function runDocker(args: string[], timeoutMs = dockerTimeoutMs(args)): Promise<ExecResult> {
  return spawnWithTimeout('docker', args, timeoutMs);
}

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
  disconnect(part: string): Promise<void>;
  connect(part: string, ip: string): Promise<void>;
  listParts(): Promise<string[]>;
  dockerRootDir(): Promise<string | null>;
  tailLogs(part: string, sinceIso: string): Promise<string>;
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

export function createSoakDocker(run: string): SoakDocker {
  const open = new Set<Promise<unknown>>();
  let closed = false;

  async function call(args: string[], allowClosed = false): Promise<string> {
    if (closed && !allowClosed) throw new Error('the stack is going down');
    const running = runDocker(args);
    open.add(running);
    const result = await running.finally(() => open.delete(running));
    if (result.code !== 0) throw new Error(`docker ${args[0]} failed: ${result.err.trim()}`);
    return result.out;
  }
  const lines = async (args: string[]) => (await runDocker(args)).out.split('\n').filter(Boolean);
  const containers = () => lines(['ps', '-aq', '--filter', `label=${LABEL}=${run}`]);
  const networks = () => lines(['network', 'ls', '-q', '--filter', `label=${LABEL}=${run}`]);
  const nameOf = (part: string) => `${run}-${part}`;

  const base: SoakDocker = {
    run,
    start: async (spec) => {
      await base.startCapped(spec);
      return undefined;
    },
    startCapped: async (spec) => {
      await call(soakRunArgs(run, spec));
    },
    exec: (part, args) => call(['exec', nameOf(part), ...args]),
    inspect: (part, format) => call(['inspect', '--format', format, nameOf(part)]).then((t) => t.trim()),
    stop: async (part, seconds = 5) => {
      await call(['stop', '-t', String(seconds), nameOf(part)], true).catch(() => {});
    },
    kill: async (part, signal = 'SIGKILL') => {
      await call(['kill', '-s', signal, nameOf(part)], true).catch(() => {});
    },
    rm: async (part) => {
      await call(['rm', '-fv', nameOf(part)], true).catch(() => {});
    },
    disconnect: async (part) => {
      await call(['network', 'disconnect', '-f', run, nameOf(part)]);
    },
    connect: async (part, ip) => {
      await call(['network', 'connect', '--ip', ip, run, nameOf(part)]);
    },
    listParts: async () => {
      const names = await lines(['ps', '--format', '{{.Names}}', '--filter', `label=${LABEL}=${run}`]);
      return names.filter((n) => n.startsWith(`${run}-`)).map((n) => n.slice(run.length + 1));
    },
    dockerRootDir: async () => {
      const res = await runDocker(['info', '--format', '{{.DockerRootDir}}']);
      if (res.code !== 0) return null;
      const dir = res.out.trim();
      return dir || null;
    },
    tailLogs: async (part, sinceIso) => {
      const result = await runDocker(['logs', '--since', sinceIso, nameOf(part)]);
      return result.out + result.err;
    },
    async readOpenFiles(part, pid) {
      try {
        return readdirSync(`/proc/${pid}/fd`).length;
      } catch {
        // Container PIDs may belong to another uid; ask docker exec inside its own namespace.
        const res = await runDocker(['exec', nameOf(part), 'sh', '-c', 'ls -1 /proc/1/fd 2>/dev/null | wc -l']);
        if (res.code !== 0) return null;
        const count = Number(res.out.trim());
        return Number.isFinite(count) && count >= 0 ? count : null;
      }
    },
    async readContainerMetrics(part) {
      try {
        const raw = await call(['inspect', '--format', '{{.State.Pid}}|{{.State.Running}}|{{.RestartCount}}', nameOf(part)], true);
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
    async network(first = Math.floor(Math.random() * 256)): Promise<string> {
      for (let step = 0; step < 256; step++) {
        const prefix = `10.231.${(first + step) % 256}`;
        try {
          await call([
            'network', 'create', '--internal', '--subnet', `${prefix}.0/24`,
            '--opt', 'com.docker.network.bridge.gateway_mode_ipv4=isolated',
            '--label', `${LABEL}=${run}`, run,
          ]);
          return prefix;
        } catch (error) {
          if (!String(error).includes('overlaps')) throw error;
        }
      }
      throw new Error('no free subnet in 10.231.0.0/16');
    },
    watchDeaths(told) {
      const child = spawn(
        'docker',
        ['events', '--filter', `label=${LABEL}=${run}`, '--filter', 'event=die', '--format', '{{.Actor.Attributes.name}}'],
        { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      child.stdout.on('data', (chunk: Buffer) => {
        for (const name of chunk.toString().split('\n').filter(Boolean)) told(name.slice(run.length + 1));
      });
      return () => void child.kill();
    },
    async close() {
      closed = true;
      await Promise.allSettled(open);
    },
    async logs() {
      const found = [];
      for (const id of await containers()) {
        const name = (await runDocker(['inspect', '--format', '{{.Name}}', id])).out.trim();
        const { out, err } = await runDocker(['logs', '--timestamps', id]);
        found.push({ part: name.slice(run.length + 2), text: out + err });
      }
      return found;
    },
    async sweep() {
      for (let round = 0; round < 5; round++) {
        const left = await containers();
        if (left.length > 0) await runDocker(['rm', '-fv', ...left]);
        const nets = await networks();
        if (nets.length > 0) await runDocker(['network', 'rm', ...nets]);
        if ((await containers()).length + (await networks()).length === 0) return;
        await new Promise((next) => setTimeout(next, 500));
      }
      throw new Error(`containers or networks are left, see: docker ps -a --filter label=${LABEL}=${run}`);
    },
  };
  return base;
}
