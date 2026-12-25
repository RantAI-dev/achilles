/**
 * Long-running soak runner for a LiveKit-compatible media server:
 *
 *   bun rig/media/soak/soak.ts --recipe rig/media/recipes/livekit.json --hours 8 --out /tmp/soak
 *   bun rig/media/soak/soak.ts --recipe ~/.cache/ours.json --hours 8 --minutes 20 --seed 42 --out /tmp/rehearsal
 *   bun rig/media/soak/soak.ts --report /tmp/rehearsal
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { hostOf } from '../cases/host.ts';
import { PORT } from '../driver/protocol.ts';
import { redact } from '../driver/redact.ts';
import { SCRIPTS } from '../run/room.ts';
import { browserContainer } from '../stack/browser.ts';
import { splitCores } from '../stack/cores.ts';
import { openDriverLink } from '../stack/driverLink.ts';
import { keepUntilDown } from '../stack/lifetime.ts';
import { fillConfig, readRecipe, type ServerKeys } from '../stack/recipe.ts';
import { startShaper } from '../stack/shaper.ts';
import { serverContainer } from '../stack/stack.ts';
import { joinToken, serviceToken } from '../stack/token.ts';
import { openCalmWatcher } from './calm.ts';
import { createSoakDocker } from './docker.ts';
import { createOverloadController, IpPool, lkSpec, overloadHostSpec } from './drivers.ts';
import { buildConfig, buildPlan, CALM_PEOPLE } from './plan.ts';
import { reportFolder } from './report.ts';
import { createSampler, type SamplerState } from './sampler.ts';
import type { Act, PlannedChurn, PlannedOffice, PlannedReload, SoakConfig } from './types.ts';

const SIGNAL_PORT = 7880;
const MIN_FREE_MEM_MB = 500;
const RIG = resolve(import.meta.dir, '..');

async function bundlePage(scripts: Record<string, string>, outdir: string) {
  for (const [name, path] of Object.entries(scripts)) {
    const built = await Bun.build({ entrypoints: [resolve(path)], outdir, naming: `${name}.[ext]`, target: 'browser' });
    if (!built.success) throw new Error(`${path} does not build: ${built.logs.join('\n')}`);
  }
}

async function runSoak(config: SoakConfig, recipePath: string, outDir: string, cores?: string) {
  const recipe = readRecipe(recipePath);
  const split = splitCores(cores);
  const run = `mrig-${randomBytes(4).toString('hex')}`;
  const docker = createSoakDocker(run);
  const keys: ServerKeys = { key: 'rig', secret: randomBytes(24).toString('hex') };
  const out = resolve(outDir);
  if (existsSync(join(out, 'config.json'))) throw new Error(`${out} already holds a soak run`);
  mkdirSync(join(out, 'logs'), { recursive: true });
  writeFileSync(join(out, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);

  const actsPath = join(out, 'acts.ndjson');
  const writeAct = (act: Omit<Act, 't'> & { t?: number }) => {
    const line: Act = { t: act.t ?? Date.now(), ...act };
    appendFileSync(actsPath, `${JSON.stringify(line)}\n`);
  };

  const temp = mkdtempSync(join(tmpdir(), `${run}-`));
  const at = (name: string) => join(temp, name);
  for (const folder of ['exchange', 'site', 'wire']) mkdirSync(at(folder));
  const link = openDriverLink(at('exchange'));
  const stopWatching = docker.watchDeaths((part) => {
    if (part === 'server' || part === 'driver' || part === 'ana') {
      link.end(`container ${part} stopped`);
    }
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
  const timers: ReturnType<typeof setTimeout>[] = [];
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const schedule = (ms: number, fn: () => Promise<void> | void) => {
    const delay = Math.max(0, ms);
    const id = setTimeout(() => {
      activeTimers.delete(id);
      if (stoppedEarly) return;
      Promise.resolve(fn()).catch((err) => console.error(`soak step error: ${redact(String(err), [keys.secret])}`));
    }, delay);
    activeTimers.add(id);
    timers.push(id);
  };

  const calm = openCalmWatcher(out, CALM_PEOPLE);
  const service = (method: string, body: object, grant: Parameters<typeof serviceToken>[1]) =>
    link.post(`/twirp/livekit.RoomService/${method}`, serviceToken(keys, grant), body);
  const host = hostOf(service, 'calm');
  const dockerRoot = await docker.dockerRootDir();
  const sampler = createSampler({
    outDir: out,
    dockerRoot,
    docker,
    host,
    calm,
    browserPart: CALM_PEOPLE[0],
    secrets: [keys.secret],
    getState: () => state,
  });

  const lifetime = keepUntilDown(async (interrupted) => {
    for (const id of timers) clearTimeout(id);
    activeTimers.clear();
    if (interrupted) {
      stoppedEarly ??= 'interrupted';
      writeAct({ kind: 'stop-reason', detail: { reason: stoppedEarly } });
      link.end(stoppedEarly);
    }
    await link.finish().catch(() => {});
    link.close();
    stopWatching();
    await docker.close();
    try {
      for (const { part, text } of await docker.logs()) {
        writeFileSync(join(out, 'logs', `${part}.log`), redact(text, [keys.secret]));
      }
    } finally {
      await docker.sweep();
      rmSync(temp, { recursive: true, force: true });
      const { markdown } = reportFolder(out);
      console.log(`\n${markdown}`);
    }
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

    // Limits across all containers together stay at 3056 MB (< 3 GB) and 4.0 CPUs.
    const browserSpec = browserContainer(config.browser, {
      people: CALM_PEOPLE,
      ip: ip.browser,
      driver: `${ip.driver}:${PORT}`,
      cores: split.others,
    });
    browserSpec.memory = '1216m';
    browserSpec.shm = '256m';
    browserSpec.cpus = 1.2;
    await docker.startCapped(browserSpec);

    await docker.startCapped(overloadHostSpec(ip.overload, split.others));
    const shaper = await startShaper(docker, { part: 'overload-host', ip: ip.overload }, { part: 'server', ip: ip.server }, split.others);
    const overload = createOverloadController({ docker, shaper, serverIp: ip.server, keys, cores: split.others });

    await Promise.all(CALM_PEOPLE.map((who) => link.waitFor(`page of ${who}`, 60_000)));
    const joinCalm = async (who: string, person: number) => {
      await link.tell(who, 'join', { url: `ws://${ip.server}:${SIGNAL_PORT}`, token: joinToken(keys, who, { room: 'calm' }) });
      await link.tell(who, 'publish', { source: 'camera', person, size: 'small' });
      await link.tell(who, 'publish', { source: 'microphone', person });
      state.joinsSinceStart += 1;
    };
    await Promise.all(CALM_PEOPLE.map((who, i) => joinCalm(who, i + 1)));
    state.expectedPeopleByRoom.calm = CALM_PEOPLE.length;

    const t0 = Date.now();
    config.startedAt = t0;
    writeFileSync(join(out, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
    writeAct({ t: t0, kind: 'start', room: 'calm', people: CALM_PEOPLE.length, detail: { seed: config.seed, rehearsal: config.rehearsal, keepFreeGb: config.keepFreeGb, outDir: out, dockerRoot } });
    console.log(`soak started: ${config.recipeName}, seed=${config.seed}, duration=${Math.round(config.durationMs / 60_000)}m, drain=${Math.round(config.drainMs / 60_000)}m, keepFreeGb=${config.keepFreeGb}, out=${out}, dockerRoot=${dockerRoot ?? 'unknown'}`);

    const plan = buildPlan(config);
    const contextAt = (t: number) => {
      const rel = t - t0;
      const overloadOn = plan.overloads.some((s) => rel >= s.start && rel < s.end);
      const reloading = plan.reloads.some((r) => rel >= r.startMs && rel < r.endMs);
      return { overloadOn, reloading };
    };

    const runChurn = async (c: PlannedChurn) => {
      const myIp = ips.take();
      const total = c.videoPubs + c.audioPubs + c.subs;
      writeAct({ kind: 'churn-start', room: c.room, group: c.group, people: total, detail: { mode: c.mode, returns: c.returns } });
      state.expectedPeopleByRoom[c.room] = total;
      state.joinsSinceStart += total;
      await docker.startCapped(
        lkSpec({
          part: c.group,
          room: c.room,
          identityPrefix: c.group,
          serverIp: ip.server,
          keys,
          net: { ip: myIp },
          videoPubs: c.videoPubs,
          audioPubs: c.audioPubs,
          subs: c.subs,
          durationSec: Math.ceil((c.endMs - c.startMs) / 1000) + 15,
          memory: '64m',
          cpus: 0.05,
          pids: 96,
          cores: split.others,
        }),
      );
      schedule(t0 + c.endMs - Date.now(), async () => {
        if (c.mode === 'leave') {
          writeAct({ kind: 'churn-leave', room: c.room, group: c.group, people: 0 });
          state.expectedPeopleByRoom[c.room] = 0;
          await docker.stop(c.group, 5);
          await docker.rm(c.group);
          ips.release(myIp);
        } else if (c.mode === 'kill') {
          writeAct({ kind: 'churn-kill', room: c.room, group: c.group, people: 0 });
          state.expectedPeopleByRoom[c.room] = 0;
          await docker.kill(c.group, 'SIGKILL');
          await docker.rm(c.group);
          ips.release(myIp);
        } else {
          writeAct({ kind: 'churn-cut', room: c.room, group: c.group, people: 0 });
          state.expectedPeopleByRoom[c.room] = 0;
          await docker.disconnect(c.group).catch(() => {});
          if (c.returns) {
            schedule(c.returnAfterMs, async () => {
              await docker.connect(c.group, myIp).catch(() => {});
              writeAct({ kind: 'churn-return', room: c.room, group: c.group, people: total });
              state.expectedPeopleByRoom[c.room] = total;
              state.returnsSinceStart += total;
              schedule(15_000, async () => {
                writeAct({ kind: 'churn-leave', room: c.room, group: c.group, people: 0 });
                state.expectedPeopleByRoom[c.room] = 0;
                await docker.stop(c.group, 5);
                await docker.rm(c.group);
                ips.release(myIp);
              });
            });
          } else {
            schedule(95_000, async () => {
              await docker.rm(c.group);
              ips.release(myIp);
            });
          }
        }
      });
    };

    const runOffice = async (o: PlannedOffice) => {
      const myIp = `${prefix}.${30 + (o.hour % 15)}`;
      const part = `office-${o.hour}`;
      writeAct({ kind: 'office-start', room: o.room, people: o.size, detail: { returns: o.returns } });
      state.expectedPeopleByRoom[o.room] = o.size;
      state.joinsSinceStart += o.size;
      await docker.startCapped(
        lkSpec({
          part,
          room: o.room,
          identityPrefix: part,
          serverIp: ip.server,
          keys,
          net: { ip: myIp },
          videoPubs: 3,
          audioPubs: 6,
          subs: 6,
          durationSec: Math.ceil((o.endMs - o.joinMs) / 1000) + 30,
          memory: '160m',
          cpus: 0.15,
          pids: 192,
          cores: split.others,
        }),
      );
      schedule(t0 + o.cutMs - Date.now(), async () => {
        state.officeCut = o.room;
        state.expectedPeopleByRoom[o.room] = 0;
        writeAct({ kind: 'office-cut', room: o.room, people: o.size });
        await docker.disconnect(part).catch(() => {});
        if (o.returns) {
          schedule(o.returnAfterMs, async () => {
            await docker.connect(part, myIp).catch(() => {});
            state.officeCut = null;
            state.expectedPeopleByRoom[o.room] = o.size;
            state.returnsSinceStart += o.size;
            writeAct({ kind: 'office-return', room: o.room, people: o.size });
            schedule(Math.max(5000, t0 + o.endMs - Date.now()), async () => {
              state.expectedPeopleByRoom[o.room] = 0;
              writeAct({ kind: 'office-end', room: o.room, people: 0 });
              await docker.stop(part, 5);
              await docker.rm(part);
            });
          });
        } else {
          schedule(Math.max(5000, t0 + o.endMs - Date.now()), async () => {
            state.officeCut = null;
            await docker.rm(part);
          });
        }
      });
    };

    const runReload = async (r: PlannedReload) => {
      const personNo = CALM_PEOPLE.indexOf(r.who) + 1;
      state.calmReloading = r.who;
      writeAct({ kind: 'calm-reload-start', room: 'calm', who: r.who });
      try {
        await link.tell(r.who, 'reload', {});
        await link.waitFor(`page of ${r.who}`, 60_000);
        await joinCalm(r.who, personNo);
      } catch (err) {
        writeAct({ kind: 'calm-error', room: 'calm', who: r.who, detail: { error: redact(String(err), [keys.secret]) } });
      }
      schedule(Math.max(0, t0 + r.endMs - Date.now()), () => {
        if (state.calmReloading === r.who) state.calmReloading = null;
        writeAct({ kind: 'calm-reload-end', room: 'calm', who: r.who });
      });
    };

    for (const s of plan.overloads) {
      schedule(s.start, async () => {
        state.overloadOn = true;
        state.expectedPeopleByRoom.overload = overload.people;
        state.joinsSinceStart += overload.people;
        writeAct({ kind: 'overload-start', room: 'overload', people: overload.people });
        await overload.start(Math.ceil((s.end - s.start) / 1000));
      });
      schedule(s.end, async () => {
        state.overloadOn = false;
        state.expectedPeopleByRoom.overload = 0;
        writeAct({ kind: 'overload-stop', room: 'overload', people: 0 });
        await overload.stop();
      });
    }
    for (const rest of plan.rests) {
      schedule(rest.start, () => {
        state.resting = true;
        writeAct({ kind: 'rest-start' });
      });
      schedule(rest.end - 5000, () => {
        writeAct({ kind: 'rest-measure' });
      });
      schedule(rest.end, () => {
        state.resting = false;
        writeAct({ kind: 'rest-end' });
      });
    }
    for (const r of plan.reloads) schedule(r.startMs, () => runReload(r));
    for (const o of plan.offices) schedule(o.joinMs, () => runOffice(o));
    for (const c of plan.churns) schedule(c.startMs, () => runChurn(c));

    // Final empty drain: everybody leaves, including the calm room.
    const drainAt = config.durationMs - config.drainMs;
    schedule(drainAt, async () => {
      await overload.stop();
      state.overloadOn = false;
      for (const who of CALM_PEOPLE) await link.tell(who, 'leave', {}).catch(() => {});
      calmLeft = true;
      for (const room of Object.keys(state.expectedPeopleByRoom)) state.expectedPeopleByRoom[room] = 0;
      writeAct({ kind: 'calm-leave', room: 'calm', people: 0 });
      writeAct({ kind: 'drain-start' });
      await sampler();
    });

    let lastSample = await sampler();
    let maxBrowserThrottled: number | null = lastSample.browserThrottledShare;
    const endAt = t0 + config.durationMs;
    while (Date.now() < endAt && !stoppedEarly) {
      const sample = lastSample;
      if (sample.browserThrottledShare !== null) {
        maxBrowserThrottled = Math.max(maxBrowserThrottled ?? 0, sample.browserThrottledShare);
      }
      const flushed = calm.flushMinutes(Date.now(), contextAt, maxBrowserThrottled);
      if (flushed.length > 0) maxBrowserThrottled = null;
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
      await link.pause(Math.min(config.sampleEveryMs, Math.max(250, endAt - Date.now())));
      lastSample = await sampler();
    }

    if (!stoppedEarly) {
      if (!calmLeft) {
        for (const who of CALM_PEOPLE) await link.tell(who, 'leave', {}).catch(() => {});
        writeAct({ kind: 'calm-leave', room: 'calm', people: 0 });
      }
      writeAct({ kind: 'drain-end' });
      const finalSample = await sampler();
      if (finalSample.browserThrottledShare !== null) {
        maxBrowserThrottled = Math.max(maxBrowserThrottled ?? 0, finalSample.browserThrottledShare);
      }
      calm.flushMinutes(Date.now(), contextAt, maxBrowserThrottled);
      writeAct({ kind: 'end' });
    }
  } catch (err) {
    stoppedEarly ??= redact(String(err), [keys.secret]);
    writeAct({ kind: 'stop-reason', detail: { reason: stoppedEarly } });
    throw err;
  } finally {
    await lifetime.down();
  }
}

function main() {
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
    const { markdown } = reportFolder(resolve(values.report));
    console.log(markdown);
    return;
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
  const config = buildConfig({
    recipeName: recipe.name,
    serverMemory: recipe.memory,
    hours: Number(values.hours),
    minutes: values.minutes !== undefined ? Number(values.minutes) : undefined,
    seed,
    startedAt: Date.now(),
    keepFreeGb,
    browser: values.browser,
  });
  return runSoak(config, values.recipe, values.out, values.cores);
}

if (import.meta.main) {
  await main();
}
