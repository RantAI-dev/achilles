import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { freemem, loadavg, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BrowserKind, ServerRecipe, StepMark, StepName } from '../types.ts';
import { PORT, type CommandName, type Commands, type HttpAnswer } from '../driver/protocol.ts';
import { redact } from '../driver/redact.ts';
import { browserContainer } from './browser.ts';
import { splitCores, type Split } from './cores.ts';
import { dockerFor, type ContainerSpec } from './docker.ts';
import { openDriverLink } from './driverLink.ts';
import { keepUntilDown } from './lifetime.ts';
import { fillConfig, type ServerKeys } from './recipe.ts';
import { sendersContainer } from './senders.ts';
import type { UpMark } from './shape.ts';
import { startShaper } from './shaper.ts';
import { joinToken, serviceToken, type Grants, type ServiceGrant } from './token.ts';
import { wireOf, type Wire } from './wire.ts';

const RIG = resolve(import.meta.dir, '..');
/** The signalling port every recipe has to use. */
const SIGNAL_PORT = 7880;

export interface StackOptions {
  recipe: ServerRecipe;
  /** Folder for `events.ndjson`, `run.json` and the logs. Nothing in it holds a token. */
  out: string;
  /** Script of the page and of its worklets: `{ page: '/…/page.ts' }` is served as `/page.js`. */
  scripts: { page: string; [name: string]: string };
  /** One browser per entry, none at all for people who have only a wire. People of one entry share a browser and can not be shaped. */
  browsers: { kind: BrowserKind; people: string[] }[];
  /** The person whose network is shaped. */
  shaped?: string;
  /** Cores for the whole stack, as docker writes them: `0-3`. Without them nothing is pinned. */
  cores?: string;
  /** How many of `cores`, from the last one on, belong to the server alone. One when absent. */
  serverCores?: number;
}

export interface CpuUse {
  periods: number;
  throttled: number;
  usedMs: number;
}

export interface Stack {
  run: string;
  out: string;
  tell<K extends CommandName>(who: string, name: K, needs: Commands[K]['needs'], ms?: number): Promise<Commands[K]['gives']>;
  /** Tells a page to join, with a token made here. `as` is the identity in the room, the name of the page when absent. */
  join(who: string, grants: Grants, needs?: Partial<Commands['join']['needs']>, as?: string): Promise<Commands['join']['gives']>;
  /** People without a browser, who live in the driver. */
  wire: Wire;
  /** Starts a container of `livekit-cli` audio publishers in the given room. */
  senders(room: string, count: number): Promise<void>;
  /** One call to the room service of the server, over HTTP and with a token made for it, as our server does it. */
  service(method: string, body: object, grant: ServiceGrant): Promise<HttpAnswer>;
  /** Waits until the page of this person is there again, after `reload`. */
  pageOf(who: string): Promise<void>;
  /** Starts a step for the shaped person. The returned function ends it. */
  begin(step: StepName): Promise<() => Promise<StepMark>>;
  /** One step of a length that is kept to the millisecond, which `begin` and its end can not promise. */
  hold(step: Exclude<StepName, 'clean'>, ms: number): Promise<StepMark>;
  /** Slows only what the shaped person sends to the server. The returned function ends it. */
  slowUp(kbit: number): Promise<() => Promise<UpMark>>;
  /** Waits, and rejects at once when a page falls silent or a container stops. */
  pause(ms: number): Promise<void>;
  /** CPU use of each browser container, by the first person in it. */
  cpu(): Promise<Record<string, CpuUse>>;
  /** CPU use of the server container, null when the host can not tell. */
  serverCpu(): Promise<CpuUse | null>;
}

export function parseCpuStat(text: string): CpuUse {
  const read = (name: string) => Number(new RegExp(`^${name} (\\d+)$`, 'm').exec(text)?.[1] ?? 0);
  return { periods: read('nr_periods'), throttled: read('nr_throttled'), usedMs: Math.round(read('usage_usec') / 1000) };
}

/** Where the host keeps the counters of a container, from `/proc/<pid>/cgroup` of its process. */
export function cpuStatPath(procCgroup: string): string | null {
  const group = /^0::(\/.+)$/m.exec(procCgroup)?.[1];
  return group ? `/sys/fs/cgroup${group}/cpu.stat` : null;
}

function check({ browsers, shaped, cores, serverCores }: StackOptions): Split {
  const people = browsers.flatMap((browser) => browser.people);
  if (new Set(people).size !== people.length) throw new Error('two people have the same name');
  for (const name of people) if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`not a name for a person: ${name}`);
  for (const name of ['server', 'driver']) if (people.includes(name)) throw new Error(`"${name}" is the name of a container`);
  if (shaped !== undefined && !browsers.some(({ people: [only, ...more] }) => only === shaped && more.length === 0)) {
    throw new Error(`${shaped} needs a browser alone to be shaped`);
  }
  return splitCores(cores, serverCores);
}

/** The server was started and never answered. Later faults are those of a server that did start. */
export class ServerDidNotStart extends Error {}

/** A sender container that finishes cleanly with code 0 ends on purpose; any other death stops the stack. */
export const deathStopsRun = (part: string, exitCode?: string): boolean =>
  !(part.startsWith('senders') && exitCode === '0');

/** Tells a server that stopped or stayed silent from a rig that broke while waiting for it. */
export function serverFault(error: Error): Error {
  return /^(the container server stopped|the start of the server took|docker run failed)/.test(error.message)
    ? new ServerDidNotStart(error.message)
    : error;
}

async function bundle(scripts: Record<string, string>, outdir: string, target: 'browser' | 'bun' = 'browser') {
  for (const [name, path] of Object.entries(scripts)) {
    const built = await Bun.build({ entrypoints: [resolve(path)], outdir, naming: `${name}.[ext]`, target });
    if (!built.success) throw new Error(`${path} does not build: ${built.logs.join('\n')}`);
  }
}

export function serverContainer(recipe: ServerRecipe, ip: string, config: string, split: Split): ContainerSpec {
  const mounts = [{ from: config, to: '/rig-config.yaml' }];
  if (recipe.binary) mounts.push({ from: recipe.binary, to: '/server' });
  return {
    part: 'server',
    image: recipe.image,
    command: recipe.command.map((word) => word.replaceAll('{config}', '/rig-config.yaml')),
    net: { ip },
    memory: recipe.memory,
    cpus: split.serverCpus,
    pids: 512,
    cores: split.server,
    mounts,
    env: recipe.env,
    seccomp: recipe.seccomp,
    ulimits: recipe.ulimits,
    user: recipe.user,
  };
}

/**
 * Starts network, server, driver, browsers and shaping, hands them to `work`, and takes everything
 * down afterwards: when `work` is done, when it or the start fails, and on Ctrl-C.
 */
export async function withStack<T>(options: StackOptions, work: (stack: Stack) => Promise<T>): Promise<T> {
  const split = check(options);
  const { recipe, browsers } = options;
  const run = `mrig-${randomBytes(4).toString('hex')}`;
  const docker = dockerFor(run);
  const keys: ServerKeys = { key: 'rig', secret: randomBytes(24).toString('hex') };
  const out = resolve(options.out);
  const logs = join(out, 'logs');
  if (existsSync(join(out, 'run.json'))) throw new Error(`${out} already holds a run`);
  mkdirSync(logs, { recursive: true });
  const temp = mkdtempSync(join(tmpdir(), `${run}-`));
  const at = (name: string) => join(temp, name);
  for (const folder of ['exchange', 'site', 'wire']) mkdirSync(at(folder));
  const link = openDriverLink(at('exchange'));
  const stopWatching = docker.watchDeaths((part, exitCode) => {
    if (deathStopsRun(part, exitCode)) link.end(`the container ${part} stopped by itself`);
  });
  let senderCount = 0;
  const parts = browsers.map(({ people }) => people[0] as string);

  const cpu = async () => {
    const stats = parts.map(async (part) => [part, parseCpuStat(await docker.exec(part, ['cat', '/sys/fs/cgroup/cpu.stat']))] as const);
    return Object.fromEntries(await Promise.all(stats));
  };
  // Read from the host: a server image need not have a shell or `cat`, and nothing starts in it.
  // It is read between two steps, where asking docker each time would take up to a second.
  let serverStat: string | null = null;
  const serverCpu = async () => {
    try {
      serverStat ??= cpuStatPath(readFileSync(`/proc/${await docker.inspect('server', '{{.State.Pid}}')}/cgroup`, 'utf8'));
      return serverStat ? parseCpuStat(readFileSync(serverStat, 'utf8')) : null;
    } catch {
      return null;
    }
  };
  const info: Record<string, unknown> = {
    run, recipe: recipe.name, image: recipe.image, browsers, shaped: options.shaped, cores: options.cores, split,
    started: new Date().toISOString(), loadAtStart: loadavg(),
  };

  const keepEvidence = async () => {
    for (const { part, text } of await docker.logs()) writeFileSync(join(logs, `${part}.log`), redact(text, [keys.secret]));
    Object.assign(info, { ended: new Date().toISOString(), loadAtEnd: loadavg(), freeMemoryMb: Math.round(freemem() / 2 ** 20) });
    writeFileSync(join(out, 'run.json'), `${JSON.stringify(info, null, 2)}\n`);
  };
  const lifetime = keepUntilDown(async (interrupted) => {
    if (interrupted) {
      info.failed = 'interrupted';
      link.end('interrupted');
    }
    // Best effort: the driver or a browser may be the thing that broke.
    await link.finish().catch(() => {});
    info.cpu = await cpu().catch(() => null);
    link.close();
    stopWatching();
    await docker.close();
    try {
      await keepEvidence();
    } finally {
      // A full disk must not leave browsers running.
      await docker.sweep();
      rmSync(temp, { recursive: true, force: true });
    }
  });

  try {
    await bundle(options.scripts, at('site'));
    await bundle({ clients: join(RIG, 'wire', 'clients.ts') }, at('wire'), 'bun');
    const prefix = await docker.network();
    const ip = { server: `${prefix}.10`, driver: `${prefix}.11`, person: (index: number) => `${prefix}.${20 + index}` };
    writeFileSync(at('server.yaml'), fillConfig(recipe.config, ip.server, keys));
    await docker.start(serverContainer(recipe, ip.server, at('server.yaml'), split)).catch((error: Error) => {
      throw serverFault(error);
    });
    await docker.start({
      part: 'driver',
      image: 'debian:trixie-slim',
      command: ['/bun', '/rig/driver/driver.ts'],
      net: { ip: ip.driver },
      memory: '512m',
      cpus: 1,
      pids: 64,
      cores: split.others,
      user: `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      env: { PEOPLE: browsers.flatMap(({ people }) => people).join(','), SERVER: `http://${ip.server}:${SIGNAL_PORT}/` },
      mounts: [
        { from: process.execPath, to: '/bun' },
        { from: RIG, to: '/rig' },
        { from: at('site'), to: '/site' },
        { from: at('wire'), to: '/wire' },
        { from: at('exchange'), to: '/exchange', write: true },
        { from: out, to: '/out', write: true },
      ],
    });
    await link.waitFor('server', 20_000).catch((error: Error) => {
      throw serverFault(error);
    });
    await Promise.all(
      browsers.map(({ kind, people }, index) =>
        docker.start(browserContainer(kind, { people, ip: ip.person(index), driver: `${ip.driver}:${PORT}`, cores: split.others })),
      ),
    );
    const shaped = options.shaped;
    const shaper = shaped
      ? await startShaper(docker, { part: shaped, ip: ip.person(parts.indexOf(shaped)) }, { part: 'server', ip: ip.server }, split.others)
      : null;
    const someShaper = () => {
      if (!shaper) throw new Error('nobody is shaped in this stack');
      return shaper;
    };
    const pageOf = (who: string) => link.waitFor(`page of ${who}`, 60_000);
    await Promise.all(browsers.flatMap(({ people }) => people).map(pageOf));

    const guarded = <V>(promise: Promise<V>) => Promise.race([promise, link.over]);
    return await guarded(
      work({
        run,
        out,
        tell: link.tell,
        join: (who, grants, needs, as = who) =>
          link.tell(who, 'join', { url: `ws://${ip.server}:${SIGNAL_PORT}`, token: joinToken(keys, as, grants), ...needs }),
        wire: wireOf(link, keys, ip.server),
        senders: (room, count) => {
          const index = ++senderCount;
          if (index > 7) return Promise.reject(new Error('too many sender containers in one stack'));
          return docker.start(sendersContainer({
            part: `senders-${index}`,
            ip: `${prefix}.${12 + index}`,
            serverUrl: `http://${ip.server}:${SIGNAL_PORT}`,
            keys,
            room,
            count,
            cores: split.others,
          }));
        },
        service: (method, body, grant) => link.post(`/twirp/livekit.RoomService/${method}`, serviceToken(keys, grant), body),
        pageOf,
        begin: (step) => guarded(someShaper().begin(step)),
        hold: (step, ms) => guarded(someShaper().hold(step, ms)),
        slowUp: (kbit) => guarded(someShaper().slowUp(kbit)),
        pause: link.pause,
        cpu,
        serverCpu,
      }),
    );
  } catch (error) {
    info.failed ??= redact(String(error), [keys.secret]);
    throw error;
  } finally {
    await lifetime.down();
  }
}
