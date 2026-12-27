/**
 * Long-running soak runner for a LiveKit-compatible media server:
 *
 *   bun rig/media/soak/soak.ts --recipe rig/media/recipes/livekit.json --hours 8 --out /tmp/soak
 *   bun rig/media/soak/soak.ts --recipe ~/.cache/ours.json --hours 8 --minutes 8 --seed 42 --out /tmp/part
 *   bun rig/media/soak/soak.ts --report /tmp/part
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { hostOf } from '../cases/host.ts';
import { PORT } from '../driver/protocol.ts';
import { redact } from '../driver/redact.ts';
import { SCRIPTS } from '../run/room.ts';
import { browserContainer } from '../stack/browser.ts';
import { cpusOfSet, splitCores } from '../stack/cores.ts';
import { openDriverLink } from '../stack/driverLink.ts';
import { keepUntilDown } from '../stack/lifetime.ts';
import { fillConfig, readRecipe, type ServerKeys } from '../stack/recipe.ts';
import { startShaper } from '../stack/shaper.ts';
import { serverContainer } from '../stack/stack.ts';
import { serviceToken } from '../stack/token.ts';
import { BROWSER_MEMORY, noteBrowserMemory } from './browserMemory.ts';
import { openCalmWatcher, type MinuteContext } from './calm.ts';
import { calmToken } from './calmToken.ts';
import { createSoakClock } from './clock.ts';
import { createSoakDocker } from './docker.ts';
import { createOverloadController, IpPool, overloadHostSpec } from './drivers.ts';
import { endsContainerSpec, RIG_ITSELF, waitForEndsListening } from './endedByServer.ts';
import { buildConfig, buildPlan, CALM_PEOPLE, minuteContext, resolveCores } from './plan.ts';
import { reportFolder } from './report.ts';
import { createRoomRunner } from './rooms.ts';
import { createSampler, type SamplerState } from './sampler.ts';
import { appendSession, createSessionLooks, LOOK_EVERY_MS, LOOK_FIRST_MS, SESSIONS } from './sessions.ts';
import { teardownSoak } from './teardown.ts';
import type { Act, SoakConfig } from './types.ts';

const SIGNAL_PORT = 7880;
const MIN_FREE_MEM_MB = 500;
const RIG = resolve(import.meta.dir, '..');

async function bundlePage(scripts: Record<string, string>, outdir: string) {
  for (const [name, path] of Object.entries(scripts)) {
    const built = await Bun.build({ entrypoints: [resolve(path)], outdir, naming: `${name}.[ext]`, target: 'browser' });
    if (!built.success) throw new Error(`${path} does not build: ${built.logs.join('\n')}`);
  }
}

async function runSoak(config: SoakConfig, recipePath: string, outDir: string, cores?: string): Promise<number> {
  const recipe = readRecipe(recipePath);
  const split = splitCores(cores);
  const run = `mrig-${randomBytes(4).toString('hex')}`;
  const docker = createSoakDocker(run);
  const keys: ServerKeys = { key: 'rig', secret: randomBytes(24).toString('hex') };
  const out = resolve(outDir);
  if (existsSync(join(out, 'config.json'))) throw new Error(`${out} already holds a soak run`);
  mkdirSync(join(out, 'logs', 'clients'), { recursive: true });
  // The judges ask more of a folder with a run id: that its logs are of this run and hold what the plan expects.
  config.runId = run;
  writeFileSync(join(out, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);

  const actsPath = join(out, 'acts.ndjson');
  const clock = createSoakClock();
  const calm = openCalmWatcher(out, CALM_PEOPLE, () => clock.wallOffset());
  const writeAct = (act: Omit<Act, 't'> & { t?: number }) => {
    const line: Act = { t: act.t ?? clock.now(), ...act };
    calm.noteAct(line);
    appendFileSync(actsPath, `${JSON.stringify(line)}\n`);
  };

  const temp = mkdtempSync(join(tmpdir(), `${run}-`));
  const at = (name: string) => join(temp, name);
  for (const folder of ['exchange', 'site', 'wire']) mkdirSync(at(folder));
  const link = openDriverLink(at('exchange'));
  let dieHandler: ((part: string) => void) | null = null;
  const stopWatching = docker.watchDeaths((part) => {
    dieHandler?.(part);
    if (part === 'server' || part === 'driver' || part === 'ana') link.end(`container ${part} stopped`);
  });

  const state: SamplerState = {
    overloadOn: false,
    resting: false,
    calmReloading: null,
    officeCut: null,
    expectedPeopleByRoom: {},
    joinsSinceStart: 0,
    returnsSinceStart: 0,
  };
  let stoppedEarly: string | undefined;
  let calmLeft = false;
  let endsStarted = false;
  let expectEndsExit: (() => void) | null = null;
  let exitCode = 1;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const schedule = (ms: number, fn: () => Promise<void> | void) => {
    const id = setTimeout(() => {
      if (stoppedEarly) return;
      Promise.resolve(fn()).catch((err) => {
        writeAct({ kind: 'rig-fault', detail: { reason: redact(String(err), [keys.secret]).slice(0, 200) } });
      });
    }, Math.max(0, ms));
    timers.push(id);
  };

  const service = (method: string, body: object, grant: Parameters<typeof serviceToken>[1]) =>
    link.post(`/twirp/livekit.RoomService/${method}`, serviceToken(keys, grant), body);
  const host = hostOf(service, 'calm');
  const dockerRoot = await docker.dockerRootDir().catch(() => null);
  const sampler = createSampler({
    outDir: out,
    dockerRoot,
    docker,
    host,
    calm,
    clock,
    writeAct,
    browserPart: CALM_PEOPLE[0],
    secrets: [keys.secret],
    getState: () => state,
  });

  const lifetime = keepUntilDown(async (interrupted) => {
    for (const id of timers) clearTimeout(id);
    if (interrupted) {
      stoppedEarly ??= 'interrupted';
      writeAct({ kind: 'stop-reason', detail: { reason: stoppedEarly } });
      link.end(stoppedEarly);
    }
    await noteBrowserMemory(docker.inspect, CALM_PEOPLE[0]!, writeAct);
    exitCode = await teardownSoak({
      run,
      outDir: out,
      finish: async () => {
        await link.finish().catch(() => {});
        link.close();
        if (endsStarted) {
          expectEndsExit?.();
          await docker.stop('ends', 5).catch(() => {});
        }
        stopWatching();
        await docker.close();
        // The driver has written its last events by now, and the judge reads what was said from the run's own file.
        calm.drainCounters();
      },
      saveLogs: async () => {
        for (const { part, text } of await docker.logs()) {
          writeFileSync(join(out, 'logs', `${part}.log`), redact(text, [keys.secret]));
        }
      },
      writeReport: () => {
        const { report, markdown } = reportFolder(out);
        return { exitCode: report.exitCode, markdown };
      },
      sweep: () => docker.sweep(),
      cleanupTemp: () => rmSync(temp, { recursive: true, force: true }),
    });
  });

  try {
    await bundlePage(SCRIPTS, at('site'));
    const wireBuild = await Bun.build({
      entrypoints: [join(RIG, 'wire', 'clients.ts')],
      outdir: at('wire'),
      naming: 'clients.[ext]',
      target: 'bun',
    });
    if (!wireBuild.success) throw new Error(`wire/clients.ts failed to build: ${wireBuild.logs.join('\n')}`);

    const prefix = await docker.network();
    const ip = { server: `${prefix}.10`, driver: `${prefix}.11`, browser: `${prefix}.20`, overload: `${prefix}.21` };
    const ips = new IpPool(prefix);
    writeFileSync(at('server.yaml'), fillConfig(recipe.config, ip.server, keys));

    const serverSpec = serverContainer(recipe, ip.server, at('server.yaml'), split);
    serverSpec.memory = '1024m';
    serverSpec.cpus = 1;
    await docker.startCapped(serverSpec);
    await docker.startCapped({
      part: 'driver',
      image: 'debian:trixie-slim',
      command: ['/bun', '/rig/driver/driver.ts'],
      net: { ip: ip.driver },
      memory: '128m',
      cpus: 0.2,
      pids: 64,
      cores: split.others,
      user: `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      env: { PEOPLE: CALM_PEOPLE.join(','), SERVER: `http://${ip.server}:${SIGNAL_PORT}/` },
      mounts: [
        { from: process.execPath, to: '/bun' },
        { from: RIG, to: '/rig' },
        { from: at('site'), to: '/site' },
        { from: at('wire'), to: '/wire' },
        { from: at('exchange'), to: '/exchange', write: true },
        { from: out, to: '/out', write: true },
      ],
    });
    await link.waitFor('server', 30_000);
    await docker.startCapped(endsContainerSpec(join(RIG, 'soak', 'ends.pl'), SIGNAL_PORT, split.others, run));
    endsStarted = true;
    await waitForEndsListening(
      () => docker.tailLogs('ends', '1970-01-01T00:00:00Z'),
      (ms) => link.pause(ms),
    );

    // The container limits add up to 3,120 MB with the recorder (64 MB); --cores 0-3 enforces 4 cores overall.
    const browserSpec = browserContainer(config.browser, {
      people: CALM_PEOPLE,
      ip: ip.browser,
      driver: `${ip.driver}:${PORT}`,
      cores: split.others,
    });
    browserSpec.memory = BROWSER_MEMORY;
    browserSpec.shm = '256m';
    // Only its cores limit it: a smaller quota throttles the pictures, and a throttled minute is not measured.
    browserSpec.cpus = cpusOfSet(split.others, 2);
    await docker.startCapped(browserSpec);

    await docker.startCapped(overloadHostSpec(ip.overload, split.others));
    const shaper = await startShaper(docker, { part: 'overload-host', ip: ip.overload }, { part: 'server', ip: ip.server }, split.others);
    const overload = createOverloadController({ docker, shaper, serverIp: ip.server, keys, cores: split.others });

    await Promise.all(CALM_PEOPLE.map((who) => link.waitFor(`page of ${who}`, 60_000)));
    const joinCalm = async (who: string, person: number) => {
      await link.tell(who, 'join', { url: `ws://${ip.server}:${SIGNAL_PORT}`, token: calmToken(keys, who, config) });
      await link.tell(who, 'publish', { source: 'camera', person, size: 'small' });
      await link.tell(who, 'publish', { source: 'microphone', person });
      state.joinsSinceStart += 1;
    };
    await Promise.all(CALM_PEOPLE.map((who, i) => joinCalm(who, i + 1)));
    state.expectedPeopleByRoom.calm = CALM_PEOPLE.length;

    const t0 = clock.now();
    config.startedAt = t0;
    calm.markReady(t0);
    writeFileSync(join(out, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
    writeAct({ t: t0, kind: 'start', room: 'calm', people: CALM_PEOPLE.length, detail: { seed: config.seed, rehearsal: config.rehearsal, keepFreeGb: config.keepFreeGb, outDir: out, dockerRoot, ips: { calm: ip.browser, overload: ip.overload, [RIG_ITSELF]: ip.driver } } });
    console.log(`soak started: ${config.recipeName}, seed=${config.seed}, duration=${Math.round(config.durationMs / 60_000)}m, drain=${Math.round(config.drainMs / 60_000)}m, cores=${config.cores ?? cores ?? 'unset'}, keepFreeGb=${config.keepFreeGb}, out=${out}, dockerRoot=${dockerRoot ?? 'unknown'}`);

    const plan = buildPlan(config);
    const contextAt = (start: number, end: number): MinuteContext => {
      const ctx = minuteContext(plan, start - t0, end - t0);
      return state.calmReloading !== null ? { ...ctx, reloading: true } : ctx;
    };

    const rooms = createRoomRunner({
      t0,
      now: () => clock.now(),
      prefix,
      serverIp: ip.server,
      keys,
      othersCores: split.others,
      docker,
      link,
      ips,
      overload,
      state,
      schedule,
      writeAct,
      joinCalm,
      saidAt: calm.saidAt,
      isDraining: () => calmLeft,
      saveClientLog: (part, text) => writeFileSync(join(out, 'logs', 'clients', `${part}.log`), text),
    });
    dieHandler = rooms.onContainerDied;
    expectEndsExit = () => rooms.expectExit('ends');

    for (const s of plan.overloads) {
      schedule(s.start, () => rooms.startOverload(Math.ceil((s.end - s.start) / 1000)));
      schedule(s.end, () => rooms.stopOverload());
    }
    for (const rest of plan.rests) {
      schedule(rest.start, () => {
        state.resting = true;
        writeAct({ kind: 'rest-start' });
      });
      schedule(rest.end - 5000, () => writeAct({ kind: 'rest-measure' }));
      schedule(rest.end, () => {
        state.resting = false;
        writeAct({ kind: 'rest-end' });
      });
    }
    for (const r of plan.reloads) schedule(r.startMs, () => rooms.runReload(r));
    for (const o of plan.offices) schedule(o.joinMs, () => rooms.runOffice(o));
    for (const c of plan.churns) schedule(c.startMs, () => rooms.runChurn(c));
    const look = createSessionLooks({
      link,
      stays: CALM_PEOPLE.at(-1)!,
      others: CALM_PEOPLE.slice(0, -1),
      state,
      now: () => clock.now(),
      isOver: () => calmLeft,
      write: (line) => appendSession(join(out, SESSIONS), line),
    });
    const lookAround = () => {
      schedule(LOOK_EVERY_MS, lookAround);
      return look();
    };
    schedule(LOOK_FIRST_MS, lookAround);

    const drainAt = config.durationMs - config.drainMs;
    schedule(drainAt, async () => {
      calmLeft = true;
      calm.markLeft(clock.now());
      writeAct({ kind: 'calm-leave', room: 'calm', people: 0 });
      writeAct({ kind: 'drain-start' });
      for (const room of Object.keys(state.expectedPeopleByRoom)) state.expectedPeopleByRoom[room] = 0;
      await rooms.stopOverload();
      for (const who of CALM_PEOPLE) await link.tell(who, 'leave', {}).catch(() => {});
      await sampler();
    });

    const safeSample = async () => {
      try {
        return await sampler();
      } catch (err) {
        writeAct({ kind: 'rig-fault', detail: { reason: redact(`sample failed: ${err}`, [keys.secret]).slice(0, 200) } });
        return null;
      }
    };
    let lastSample = await safeSample();
    let maxBrowserThrottled: number | null = lastSample?.browserThrottledShare ?? null;
    const endAt = t0 + config.durationMs;
    while (clock.now() < endAt && !stoppedEarly) {
      const sample = lastSample;
      if (sample) {
        if (sample.browserThrottledShare !== null) {
          maxBrowserThrottled = Math.max(maxBrowserThrottled ?? 0, sample.browserThrottledShare);
        }
        if (calm.flushMinutes(clock.now(), contextAt, maxBrowserThrottled).length > 0) maxBrowserThrottled = null;
        if (sample.freeDiskGb < config.keepFreeGb) {
          stoppedEarly = `free disk on ${out} is ${sample.freeDiskGb} GB below ${config.keepFreeGb} GB`;
          writeAct({ kind: 'stop-reason', detail: { reason: stoppedEarly } });
          break;
        }
        if (sample.dockerFreeDiskGb !== null && sample.dockerFreeDiskGb < config.keepFreeGb) {
          stoppedEarly = `free disk on ${dockerRoot ?? 'docker'} is ${sample.dockerFreeDiskGb} GB below ${config.keepFreeGb} GB`;
          writeAct({ kind: 'stop-reason', detail: { reason: stoppedEarly } });
          break;
        }
        if (sample.freeMemoryMb < MIN_FREE_MEM_MB) {
          stoppedEarly = `free memory ${sample.freeMemoryMb} MB below ${MIN_FREE_MEM_MB} MB`;
          writeAct({ kind: 'stop-reason', detail: { reason: stoppedEarly } });
          break;
        }
      } else {
        if (calm.flushMinutes(clock.now(), contextAt, maxBrowserThrottled).length > 0) maxBrowserThrottled = null;
      }
      await link.pause(Math.min(config.sampleEveryMs, Math.max(250, endAt - clock.now())));
      lastSample = await safeSample();
    }

    if (!stoppedEarly) {
      if (!calmLeft) {
        calmLeft = true;
        calm.markLeft(clock.now());
        writeAct({ kind: 'calm-leave', room: 'calm', people: 0 });
        for (const who of CALM_PEOPLE) await link.tell(who, 'leave', {}).catch(() => {});
      }
      writeAct({ kind: 'drain-end' });
      const finalSample = await safeSample();
      if (finalSample && finalSample.browserThrottledShare !== null) {
        maxBrowserThrottled = Math.max(maxBrowserThrottled ?? 0, finalSample.browserThrottledShare);
      }
      calm.flushMinutes(clock.now(), contextAt, maxBrowserThrottled);
      writeAct({ kind: 'end' });
    }
  } catch (err) {
    stoppedEarly ??= redact(String(err), [keys.secret]);
    writeAct({ kind: 'stop-reason', detail: { reason: stoppedEarly } });
    throw err;
  } finally {
    await lifetime.down();
  }
  return exitCode;
}

async function main() {
  const { values } = parseArgs({
    options: {
      recipe: { type: 'string' },
      hours: { type: 'string', default: '8' },
      minutes: { type: 'string' },
      seed: { type: 'string' },
      out: { type: 'string' },
      report: { type: 'string' },
      browser: { type: 'string', default: 'chrome' },
      cores: { type: 'string' },
      'keep-free-gb': { type: 'string', default: '12' },
    },
  });
  if (values.report) {
    const { report, markdown } = reportFolder(resolve(values.report));
    console.log(markdown);
    process.exit(report.exitCode);
  }
  if (!values.recipe || !values.out) {
    throw new Error('usage: soak.ts --recipe <file> --hours 8 --out <folder> [--minutes 20] [--seed n] [--keep-free-gb 12]');
  }
  if (values.browser !== 'chrome' && values.browser !== 'firefox') {
    throw new Error('--browser must be chrome or firefox');
  }
  const keepFreeGb = Number(values['keep-free-gb']);
  if (!Number.isFinite(keepFreeGb) || keepFreeGb < 0) throw new Error('--keep-free-gb must be a non-negative number');
  const recipe = readRecipe(values.recipe);
  const seed = values.seed !== undefined ? Number(values.seed) : Math.floor(Math.random() * 1_000_000);
  const cores = resolveCores(values.cores, cpus().length);
  const config = buildConfig({
    recipeName: recipe.name,
    serverMemory: recipe.memory,
    hours: Number(values.hours),
    minutes: values.minutes !== undefined ? Number(values.minutes) : undefined,
    seed,
    startedAt: Date.now(),
    keepFreeGb,
    cores,
    browser: values.browser,
  });
  process.exit(await runSoak(config, values.recipe, values.out, cores));
}

if (import.meta.main) {
  await main();
}
