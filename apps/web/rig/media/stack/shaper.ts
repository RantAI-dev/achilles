import type { StepMark, StepName } from '../types.ts';
import { CHROME_IMAGE } from './browser.ts';
import type { ContainerSpec, Docker } from './docker.ts';
import { CLEAR, isClear, parseCleared, parseTime, PRINT_TIME, READ_AND_CLEAR, shapeCommands, SINGLE_SEGMENTS, upCommands, type Peer, type UpMark } from './shape.ts';

const chain = (commands: string[][]) => ['sh', '-c', commands.map((words) => words.join(' ')).join(' && ')];

const sidecar = (part: string, cores?: string): ContainerSpec => ({
  part: `tc-${part}`,
  // It is the image that has `tc`.
  image: CHROME_IMAGE,
  entrypoint: 'sleep',
  command: ['infinity'],
  net: { shareWith: part },
  memory: '64m',
  cpus: 0.5,
  pids: 32,
  cores,
  netAdmin: true,
});

export interface Shaper {
  /** Sets one step and returns the function that ends it. The marks hold the times the network really changed. */
  begin(step: StepName): Promise<() => Promise<StepMark>>;
  /**
   * One step of a given length. Both ends wait for it themselves, because reaching into a container
   * takes up to a second and a half on a busy machine.
   */
  hold(step: Exclude<StepName, 'clean'>, ms: number): Promise<StepMark>;
  /** Slows only what the person sends to the server, and returns the function that ends that. */
  slowUp(kbit: number): Promise<() => Promise<UpMark>>;
}

/** Shapes the packets between one person and the server, each direction where it is sent. */
export async function startShaper(
  docker: Docker,
  person: { part: string; ip: string },
  server: { part: string; ip: string },
  cores?: string,
): Promise<Shaper> {
  const peer = async (at: { part: string; ip: string }): Promise<Peer> => ({
    ip: at.ip,
    mac: await docker.inspect(at.part, '{{range .NetworkSettings.Networks}}{{.MacAddress}}{{end}}'),
  });
  await Promise.all([docker.start(sidecar(person.part, cores)), docker.start(sidecar(server.part, cores))]);
  const inside = (part: string, commands: string[][]) => docker.exec(`tc-${part}`, chain(commands));
  await Promise.all([inside(person.part, [SINGLE_SEGMENTS]), inside(server.part, [SINGLE_SEGMENTS])]);
  const [personPeer, serverPeer] = await Promise.all([peer(person), peer(server)]);
  type Busy = StepName | 'slow-up';
  let busy: Busy | null = null;
  let cleanSince: number | null = null;
  /** The step whose rules may still be there, because taking them away failed too. */
  let left: Busy | null = null;

  /**
   * The same on both sides, and the first error of the two. The other side is waited for all the same:
   * what still runs there would take the rules of the next step away.
   */
  async function both<T>(work: (part: string, to: Peer) => Promise<T>): Promise<[T, T]> {
    const sides = [work(person.part, serverPeer), work(server.part, personPeer)] as const;
    const all = Promise.all(sides);
    // It is thrown below. Until then nobody listens, and that would end the process.
    all.catch(() => {});
    await Promise.allSettled(sides);
    return all;
  }
  // The slow way up sets a queue on the person's side only. The server's side has none of ours.
  const sidesOf = (step: Busy) => (step === 'slow-up' ? [person.part] : [person.part, server.part]);
  const clear = (step: Busy) =>
    Promise.all(sidesOf(step).map((part) => inside(part, CLEAR).then(isClear).catch(() => false)))
      .then((sides) => sides.every(Boolean));

  async function take(step: Busy) {
    if (busy) throw new Error(`the step ${busy} has not ended`);
    busy = step;
    if (left === null) return;
    if (await clear(left)) {
      left = null;
      cleanSince = Date.now();
      return;
    }
    busy = null;
    throw new Error(`the rules of the step ${left} are still on the network`);
  }
  /** Part of a step. When it fails the step is over, and nothing of it may stay. */
  async function part<T>(step: Busy, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (await clear(step)) cleanSince = Date.now();
      else left = step;
      busy = null;
      throw error;
    }
  }
  const done = (step: StepName, start: number, [up, down]: readonly ReturnType<typeof parseCleared>[]): StepMark => {
    busy = null;
    cleanSince = Math.max(up!.at, down!.at);
    return { step, start, end: cleanSince, shaped: { up: up!.counters, down: down!.counters } };
  };

  return {
    async slowUp(kbit) {
      await take('slow-up');
      const start = await part('slow-up', async () =>
        parseTime(await inside(person.part, [...upCommands(kbit, serverPeer), PRINT_TIME])));
      return async () => {
        const { counters, at } = await part('slow-up', async () => parseCleared(await inside(person.part, READ_AND_CLEAR)));
        busy = null;
        cleanSince = at;
        return { kbit, start, end: at, up: counters };
      };
    },

    async hold(step, ms) {
      await take(step);
      const sides = await part(step, () =>
        both(async (at, to) => {
          const out = await inside(at, [...shapeCommands(step, to), PRINT_TIME, ['sleep', String(ms / 1000)], ...READ_AND_CLEAR]);
          const line = out.indexOf('\n') + 1;
          return { start: parseTime(out.slice(0, line)), ...parseCleared(out.slice(line)) };
        }),
      );
      return done(step, Math.min(...sides.map(({ start }) => start)), sides);
    },

    async begin(step) {
      await take(step);
      if (step === 'clean') {
        const start = cleanSince ?? Date.now();
        return async () => {
          busy = null;
          cleanSince = Date.now();
          return { step, start, end: cleanSince };
        };
      }
      const set = await part(step, () =>
        both(async (at, to) => parseTime(await inside(at, [...shapeCommands(step, to), PRINT_TIME]))));
      // From the first direction that is shaped to the last one that is free again.
      const start = Math.min(...set);
      return async () => done(step, start, await part(step, () => both(async (at) => parseCleared(await inside(at, READ_AND_CLEAR)))));
    },
  };
}
