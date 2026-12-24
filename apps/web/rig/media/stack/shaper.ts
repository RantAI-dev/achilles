import type { StepMark, StepName } from '../types.ts';
import { CHROME_IMAGE } from './browser.ts';
import type { ContainerSpec, Docker } from './docker.ts';
import { parseCleared, parseTime, PRINT_TIME, READ_AND_CLEAR, shapeCommands, SINGLE_SEGMENTS, type Peer } from './shape.ts';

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
  let busy: StepName | null = null;
  let cleanSince: number | null = null;
  const take = (step: StepName) => {
    if (busy) throw new Error(`the step ${busy} has not ended`);
    busy = step;
  };

  return {
    async hold(step, ms) {
      take(step);
      const run = async (part: string, to: Peer) => {
        const out = await inside(part, [...shapeCommands(step, to), PRINT_TIME, ['sleep', String(ms / 1000)], ...READ_AND_CLEAR]);
        const line = out.indexOf('\n') + 1;
        return { start: parseTime(out.slice(0, line)), ...parseCleared(out.slice(line)) };
      };
      const [up, down] = await Promise.all([run(person.part, serverPeer), run(server.part, personPeer)]);
      busy = null;
      cleanSince = Math.max(up.at, down.at);
      return { step, start: Math.min(up.start, down.start), end: cleanSince, shaped: { up: up.counters, down: down.counters } };
    },

    async begin(step) {
      take(step);
      if (step === 'clean') {
        const start = cleanSince ?? Date.now();
        return async () => {
          busy = null;
          cleanSince = Date.now();
          return { step, start, end: cleanSince };
        };
      }
      const set = (part: string, to: Peer) => inside(part, [...shapeCommands(step, to), PRINT_TIME]);
      // From the first direction that is shaped to the last one that is free again.
      const start = Math.min(...(await Promise.all([set(person.part, serverPeer), set(server.part, personPeer)])).map(parseTime));
      return async () => {
        const [up, down] = (
          await Promise.all([inside(person.part, READ_AND_CLEAR), inside(server.part, READ_AND_CLEAR)])
        ).map(parseCleared) as [ReturnType<typeof parseCleared>, ReturnType<typeof parseCleared>];
        busy = null;
        cleanSince = Math.max(up.at, down.at);
        return { step, start, end: cleanSince, shaped: { up: up.counters, down: down.counters } };
      };
    },
  };
}
