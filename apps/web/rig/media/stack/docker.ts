import { spawn } from 'node:child_process';

/** On every container and network of the rig. `docker ps -a --filter label=achilles.media-rig` finds leftovers. */
export const LABEL = 'achilles.media-rig';

export interface ContainerSpec {
  /** Short name. The container is called `<run>-<part>`. */
  part: string;
  image: string;
  /** Replaces the entrypoint of the image. */
  entrypoint?: string;
  command: string[];
  /** Address on the network of the run, or the part whose network space is shared. */
  net: { ip: string } | { shareWith: string };
  memory: string;
  cpus: number;
  pids: number;
  /** Cores as docker writes them, `0-3` or `0,2`. */
  cores?: string;
  user?: string;
  env?: Record<string, string>;
  mounts?: { from: string; to: string; write?: boolean }[];
  shm?: string;
  seccomp?: string;
  ulimits?: string[];
  /** Only for the containers that shape the network. */
  netAdmin?: boolean;
  /** Only for the container that watches signalling connection ends. */
  netRaw?: boolean;
}

/** The arguments of `docker` that start one container, without any right it does not need. */
export function runArgs(run: string, spec: ContainerSpec): string[] {
  const args = ['run', '-d', '--name', `${run}-${spec.part}`, '--label', `${LABEL}=${run}`];
  args.push('--cap-drop', 'ALL', '--security-opt', 'no-new-privileges');
  if (spec.netAdmin) args.push('--cap-add', 'NET_ADMIN');
  if (spec.netRaw) args.push('--cap-add', 'NET_RAW');
  if (spec.seccomp) args.push('--security-opt', `seccomp=${spec.seccomp}`);
  if ('ip' in spec.net) args.push('--network', run, '--ip', spec.net.ip);
  else args.push('--network', `container:${run}-${spec.net.shareWith}`);
  args.push('--memory', spec.memory, '--memory-swap', spec.memory);
  args.push('--cpus', String(spec.cpus), '--pids-limit', String(spec.pids));
  if (spec.cores) args.push('--cpuset-cpus', spec.cores);
  if (spec.user) args.push('--user', spec.user);
  if (spec.shm) args.push('--shm-size', spec.shm);
  for (const limit of spec.ulimits ?? []) args.push('--ulimit', limit);
  for (const [name, value] of Object.entries(spec.env ?? {})) args.push('--env', `${name}=${value}`);
  for (const mount of spec.mounts ?? []) args.push('--volume', `${mount.from}:${mount.to}${mount.write ? '' : ':ro'}`);
  if (spec.entrypoint) args.push('--entrypoint', spec.entrypoint);
  return [...args, spec.image, ...spec.command];
}

export interface DockerOptions {
  /** Extra arguments inserted right after `docker run -d` (for example log caps). */
  extraRunArgs?: readonly string[];
  /** Optional per-command timeout in ms; exceeded calls kill the child group and reject. */
  timeoutMs?: (args: readonly string[]) => number;
}

interface Result {
  code: number;
  out: string;
  err: string;
}

/**
 * Runs a command in a session of its own: Ctrl-C reaches only this process, which then takes the
 * stack down in order, instead of killing a `docker run` halfway.
 */
export function spawnWithTimeout(bin: string, args: string[], timeoutMs?: number): Promise<Result> {
  return new Promise((done, fail) => {
    const child = spawn(bin, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {
          try { child.kill('SIGKILL'); } catch { /* already exited */ }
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

const docker = (args: string[], timeoutMs?: number) => spawnWithTimeout('docker', args, timeoutMs);

/** Everything one run does with docker. After `close` nothing new starts, and only cleaning is left. */
export function dockerFor(run: string, opts?: DockerOptions) {
  const open = new Set<Promise<unknown>>();
  let closed = false;
  const raw = (args: string[]) => docker(args, opts?.timeoutMs?.(args));

  async function call(args: string[], allowClosed = false): Promise<string> {
    if (closed && !allowClosed) throw new Error('the stack is going down');
    const running = raw(args);
    open.add(running);
    const result = await running.finally(() => open.delete(running));
    if (result.code !== 0) throw new Error(`docker ${args[0]} failed: ${result.err.trim()}`);
    return result.out;
  }
  const lines = async (args: string[]) => (await raw(args)).out.split('\n').filter(Boolean);
  const containers = () => lines(['ps', '-aq', '--filter', `label=${LABEL}=${run}`]);
  const networks = () => lines(['network', 'ls', '-q', '--filter', `label=${LABEL}=${run}`]);

  return {
    run,
    call,
    start: async (spec: ContainerSpec) => {
      const args = runArgs(run, spec);
      if (opts?.extraRunArgs?.length) args.splice(2, 0, ...opts.extraRunArgs);
      await call(args);
    },
    exec: (part: string, args: string[]) => call(['exec', `${run}-${part}`, ...args]),
    inspect: (part: string, format: string) =>
      call(['inspect', '--format', format, `${run}-${part}`]).then((text) => text.trim()),

    /** Makes the closed network on the first free subnet of 10.231.0.0/16 and returns `10.231.<n>`. */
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
          // Docker decides who gets a subnet, so two stacks that start together can not both have it.
          if (!String(error).includes('overlaps')) throw error;
        }
      }
      throw new Error('no free subnet in 10.231.0.0/16');
    },

    /** Calls back with the name and exit code of each container of this run that stops by itself. */
    watchDeaths(told: (part: string, exitCode?: string) => void) {
      const child = spawn(
        'docker',
        ['events', '--filter', `label=${LABEL}=${run}`, '--filter', 'event=die', '--format', '{{.Actor.Attributes.name}} {{.Actor.Attributes.exitCode}}'],
        { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      child.stdout.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString().split('\n').filter(Boolean)) {
          const [name = '', exitCode] = line.split(' ');
          told(name.slice(run.length + 1), exitCode);
        }
      });
      return () => void child.kill();
    },

    /** Stops accepting work and waits for the calls that already reached docker. */
    async close() {
      closed = true;
      await Promise.allSettled(open);
    },

    async logs(): Promise<{ part: string; text: string }[]> {
      const found = [];
      for (const id of await containers()) {
        const name = (await raw(['inspect', '--format', '{{.Name}}', id])).out.trim();
        const { out, err } = await raw(['logs', '--timestamps', id]);
        found.push({ part: name.slice(run.length + 2), text: out + err });
      }
      return found;
    },

    /** Removes everything with the label of this run, and looks again until nothing is left. */
    async sweep() {
      for (let round = 0; round < 5; round++) {
        const left = await containers();
        if (left.length > 0) await raw(['rm', '-fv', ...left]);
        const nets = await networks();
        if (nets.length > 0) await raw(['network', 'rm', ...nets]);
        if ((await containers()).length + (await networks()).length === 0) return;
        await new Promise((next) => setTimeout(next, 500));
      }
      throw new Error(`containers or networks are left, see: docker ps -a --filter label=${LABEL}=${run}`);
    },
  };
}

export type Docker = ReturnType<typeof dockerFor>;
