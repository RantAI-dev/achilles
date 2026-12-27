/** Room act runners extracted from `soak.ts`: churn, office, overload, and calm reload. */
import { redact } from '../driver/redact.ts';
import type { DriverLink } from '../stack/driverLink.ts';
import type { ServerKeys } from '../stack/recipe.ts';
import type { SoakDocker } from './docker.ts';
import { CHURN_SPEC, churnDurationSec, IpPool, lkPeopleCount, lkSpec, OFFICE_SPEC, type OverloadController } from './drivers.ts';
import { CALM_PEOPLE } from './plan.ts';
import { CLOCK_SLACK_MS } from './clock.ts';
import { LOOK_LIMIT_MS } from './sessions.ts';
import type { SamplerState } from './sampler.ts';
import type { Act, PlannedChurn, PlannedOffice, PlannedReload } from './types.ts';

/** How long a person has to be back after the signalling was lost, and how often the client is asked. */
const COME_BACK_MS = 60_000;
const ASK_MS = 2000;
/** Enough for every join of an office. A client that talks on fills no disk. */
export const CLIENT_LOG_CHARS = 200_000;

export interface RoomRunnerDeps {
  t0: number;
  now?: () => number;
  prefix: string;
  serverIp: string;
  keys: ServerKeys;
  othersCores?: string;
  docker: SoakDocker;
  link: DriverLink;
  ips: IpPool;
  overload: OverloadController;
  state: SamplerState;
  schedule: (ms: number, fn: () => Promise<void> | void) => void;
  writeAct: (act: Omit<Act, 't'> & { t?: number }) => void;
  joinCalm: (who: string, person: number) => Promise<void>;
  /** When the client of this person last said `name`; -Infinity when it never did. */
  saidAt: (who: string, name: string) => number;
  pause?: (ms: number) => Promise<void>;
  isDraining: () => boolean;
  /** Keeps what the client of a churn or office room printed, before its container goes. */
  saveClientLog?: (part: string, text: string) => void;
}

export function createRoomRunner(deps: RoomRunnerDeps) {
  const clockNow = deps.now ?? (() => Date.now());
  const expectedExit = new Set<string>();
  const activeRoom = new Map<string, string>();
  /** Once each per overload period: a shaper that keeps dying is no single fault. */
  const restarted = new Set<string>();
  const fault = (room: string | undefined, reason: unknown) =>
    deps.writeAct({ kind: 'rig-fault', ...(room ? { room } : {}), detail: { reason: redact(String(reason), [deps.keys.secret]).slice(0, 200) } });

  const onContainerDied = async (part: string) => {
    if (expectedExit.has(part)) {
      expectedExit.delete(part);
      return;
    }
    if (part.startsWith('tc-')) {
      fault('overload', `shaper container ${part} exited unexpectedly`);
      // The network rules live with the container it shapes, so a restart can take them away before the next period.
      if (!restarted.has(part)) {
        restarted.add(part);
        await deps.docker.restart(part).catch((e) => fault('overload', `restart ${part}: ${e}`));
      }
      return;
    }
    const room = activeRoom.get(part);
    if (room) {
      const at = clockNow();
      const rawLog = await deps.docker.tailLogs(part, '1970-01-01T00:00:00Z').catch(() => '');
      const lastRaw = rawLog.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1) ?? '';
      const lastLine = redact(lastRaw, [deps.keys.secret]).slice(0, 200);
      deps.writeAct({
        t: at,
        kind: 'rig-fault',
        room,
        detail: {
          reason: lastLine ? `container ${part} exited unexpectedly: ${lastLine}` : `container ${part} exited unexpectedly`,
          lkExit: true,
          part,
          ...(lastLine ? { lastLog: lastLine } : {}),
        },
      });
    } else if (part === 'ends') {
      deps.writeAct({ kind: 'rig-fault', detail: { reason: 'container ends exited unexpectedly', endsDied: true, part } });
    } else if (part === 'server' || part === 'driver' || part === 'ana') fault(undefined, `container ${part} stopped`);
  };

  /** Only the client knows why it gave up. A log that can not be kept is no reason to leave its container behind. */
  const keepLog = async (part: string) => {
    if (!deps.saveClientLog) return;
    try {
      const text = await deps.docker.tailLogs(part, '1970-01-01T00:00:00Z', true);
      // Cut only after the redaction: a token cut in half would no longer be seen as one.
      deps.saveClientLog(part, redact(text, [deps.keys.secret]).slice(0, CLIENT_LOG_CHARS));
    } catch (e) {
      deps.writeAct({ kind: 'client-log-lost', room: activeRoom.get(part), detail: { part, error: redact(String(e), [deps.keys.secret]).slice(0, 200) } });
    }
  };

  const stopAndRm = async (part: string, mode: 'stop' | 'kill' = 'stop') => {
    expectedExit.add(part);
    if (mode === 'kill') await deps.docker.kill(part, 'SIGKILL').catch((e) => fault(activeRoom.get(part), e));
    else await deps.docker.stop(part, 5).catch((e) => fault(activeRoom.get(part), e));
    await keepLog(part);
    await deps.docker.rm(part).catch((e) => fault(activeRoom.get(part), e));
    activeRoom.delete(part);
  };

  const runChurn = async (c: PlannedChurn) => {
    if (deps.isDraining()) return;
    const myIp = deps.ips.take();
    const total = lkPeopleCount(CHURN_SPEC.videoPubs, CHURN_SPEC.audioPubs, CHURN_SPEC.subs);
    activeRoom.set(c.group, c.room);
    deps.writeAct({ kind: 'churn-start', room: c.room, group: c.group, people: total, detail: { mode: c.mode, returns: c.returns, ip: myIp } });
    deps.state.expectedPeopleByRoom[c.room] = total;
    deps.state.joinsSinceStart += total;
    try {
      await deps.docker.startCapped(
        lkSpec({
          part: c.group,
          room: c.room,
          identityPrefix: c.group,
          serverIp: deps.serverIp,
          keys: deps.keys,
          net: { ip: myIp },
          ...CHURN_SPEC,
          durationSec: churnDurationSec(c),
          memory: '64m',
          cpus: 0.3,
          pids: 96,
          cores: deps.othersCores,
        }),
      );
    } catch (err) {
      deps.state.expectedPeopleByRoom[c.room] = 0;
      deps.state.joinsSinceStart = Math.max(0, deps.state.joinsSinceStart - total);
      expectedExit.add(c.group);
      await deps.docker.rm(c.group).catch(() => {});
      deps.writeAct({ kind: 'churn-failed', room: c.room, group: c.group, people: 0 });
      fault(c.room, err);
      deps.ips.release(myIp);
      activeRoom.delete(c.group);
      return;
    }

    deps.schedule(deps.t0 + c.endMs - clockNow(), async () => {
      if (c.mode === 'leave') {
        deps.writeAct({ kind: 'churn-leave', room: c.room, group: c.group, people: 0 });
        deps.state.expectedPeopleByRoom[c.room] = 0;
        await stopAndRm(c.group, 'stop');
        deps.ips.release(myIp);
      } else if (c.mode === 'kill') {
        deps.writeAct({ kind: 'churn-kill', room: c.room, group: c.group, people: 0 });
        deps.state.expectedPeopleByRoom[c.room] = 0;
        await stopAndRm(c.group, 'kill');
        deps.ips.release(myIp);
      } else {
        deps.writeAct({ kind: 'churn-cut', room: c.room, group: c.group, people: 0 });
        deps.state.expectedPeopleByRoom[c.room] = 0;
        await deps.docker.disconnect(c.group).catch((e) => fault(c.room, `disconnect ${c.group}: ${e}`));
        if (c.returns && !deps.isDraining()) {
          deps.schedule(c.returnAfterMs, async () => {
            if (deps.isDraining()) {
              await stopAndRm(c.group, 'stop');
              deps.ips.release(myIp);
              return;
            }
            try {
              await deps.docker.connect(c.group, myIp);
              deps.writeAct({ kind: 'churn-return', room: c.room, group: c.group, people: total });
              deps.state.expectedPeopleByRoom[c.room] = total;
              deps.state.returnsSinceStart += total;
            } catch (e) {
              fault(c.room, `connect ${c.group}: ${e}`);
            }
            deps.schedule(15_000, async () => {
              deps.writeAct({ kind: 'churn-leave', room: c.room, group: c.group, people: 0 });
              deps.state.expectedPeopleByRoom[c.room] = 0;
              await stopAndRm(c.group, 'stop');
              deps.ips.release(myIp);
            });
          });
        } else {
          // After a cut without return, natural container exit is expected.
          expectedExit.add(c.group);
          deps.schedule(95_000, async () => {
            await stopAndRm(c.group, 'stop');
            deps.ips.release(myIp);
          });
        }
      }
    });
  };

  const runOffice = async (o: PlannedOffice) => {
    if (deps.isDraining()) return;
    const myIp = `${deps.prefix}.${30 + (o.hour % 15)}`;
    const part = `office-${o.hour}`;
    const size = lkPeopleCount(OFFICE_SPEC.videoPubs, OFFICE_SPEC.audioPubs, OFFICE_SPEC.subs);
    activeRoom.set(part, o.room);
    deps.writeAct({ kind: 'office-start', room: o.room, people: size, detail: { returns: o.returns, ip: myIp } });
    deps.state.expectedPeopleByRoom[o.room] = size;
    deps.state.joinsSinceStart += size;
    try {
      await deps.docker.startCapped(
        lkSpec({
          part,
          room: o.room,
          identityPrefix: part,
          serverIp: deps.serverIp,
          keys: deps.keys,
          net: { ip: myIp },
          ...OFFICE_SPEC,
          durationSec: Math.ceil((o.endMs - o.joinMs) / 1000) + 30,
          memory: '160m',
          cpus: 0.5,
          pids: 192,
          cores: deps.othersCores,
        }),
      );
    } catch (err) {
      deps.state.expectedPeopleByRoom[o.room] = 0;
      deps.state.joinsSinceStart = Math.max(0, deps.state.joinsSinceStart - size);
      expectedExit.add(part);
      await deps.docker.rm(part).catch(() => {});
      deps.writeAct({ kind: 'office-failed', room: o.room, people: 0 });
      fault(o.room, err);
      activeRoom.delete(part);
      return;
    }

    deps.schedule(deps.t0 + o.cutMs - clockNow(), async () => {
      deps.state.officeCut = o.room;
      deps.state.expectedPeopleByRoom[o.room] = 0;
      deps.writeAct({ kind: 'office-cut', room: o.room, people: size });
      await deps.docker.disconnect(part).catch((e) => fault(o.room, `disconnect ${part}: ${e}`));
      if (o.returns) {
        deps.schedule(o.returnAfterMs, async () => {
          try {
            await deps.docker.connect(part, myIp);
            deps.state.officeCut = null;
            deps.state.expectedPeopleByRoom[o.room] = size;
            deps.state.returnsSinceStart += size;
            deps.writeAct({ kind: 'office-return', room: o.room, people: size });
          } catch (e) {
            fault(o.room, `connect ${part}: ${e}`);
          }
          deps.schedule(Math.max(5000, deps.t0 + o.endMs - clockNow()), async () => {
            deps.state.expectedPeopleByRoom[o.room] = 0;
            deps.writeAct({ kind: 'office-end', room: o.room, people: 0 });
            await stopAndRm(part, 'stop');
          });
        });
      } else {
        // After a cut without return, natural container exit is expected.
        expectedExit.add(part);
        deps.schedule(Math.max(5000, deps.t0 + o.endMs - clockNow()), async () => {
          deps.state.officeCut = null;
          await stopAndRm(part, 'stop');
        });
      }
    });
  };

  const runReload = async (r: PlannedReload) => {
    if (deps.isDraining()) return;
    const personNo = CALM_PEOPLE.indexOf(r.who) + 1;
    deps.state.calmReloading = r.who;
    deps.writeAct({ kind: 'calm-reload-start', room: 'calm', who: r.who, ...(r.comesBack ? { detail: { comesBack: true, distanceMs: r.distanceMs } } : {}) });
    if (r.comesBack) {
      const lostAt = clockNow();
      let seconds: number | undefined;
      // A `reconnected` from before this loss says nothing about it, however close it was.
      const before = deps.saidAt(r.who, 'reconnected');
      try {
        await deps.link.tell(r.who, 'simulate', { scenario: 'signal-reconnect' });
        let state = 'not asked';
        let lastFailure = '';
        while (seconds === undefined) {
          await (deps.pause ?? deps.link.pause)(ASK_MS);
          const left = lostAt + COME_BACK_MS - clockNow();
          if (left <= 0) {
            throw new Error(`${r.who} is not back ${COME_BACK_MS / 1000} s after losing the signalling, state ${state}${lastFailure}`);
          }
          try {
            ({ state } = await deps.link.tell(r.who, 'look', {}, Math.min(LOOK_LIMIT_MS, left)));
          } catch (err) {
            // A busy page may not answer. Only the end of the time is an error.
            lastFailure = `, last look: ${err}`;
            continue;
          }
          // The client still says `connected` right after the loss, so it also has to have said that it is back.
          const back = deps.saidAt(r.who, 'reconnected');
          if (state === 'connected' && back > before && back >= lostAt - CLOCK_SLACK_MS) {
            seconds = Math.round((clockNow() - lostAt) / 1000);
          }
        }
      } catch (err) {
        deps.writeAct({ kind: 'calm-error', room: 'calm', who: r.who, detail: { error: redact(String(err), [deps.keys.secret]) } });
      }
      // Ends here in any case, so that what a person who did not come back says from now on counts.
      if (deps.state.calmReloading === r.who) deps.state.calmReloading = null;
      deps.writeAct({ kind: 'calm-reload-end', room: 'calm', who: r.who, detail: { comesBack: true, ...(seconds === undefined ? {} : { seconds }) } });
      return;
    }
    // Each attempt runs the whole reload -> page -> join -> publish sequence fresh.
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await deps.link.tell(r.who, 'reload', {});
        await deps.link.waitFor(`page of ${r.who}`, 60_000);
        await deps.joinCalm(r.who, personNo);
        if (deps.state.calmReloading === r.who) deps.state.calmReloading = null;
        deps.state.calmGone = deps.state.calmGone?.filter((who) => who !== r.who);
        deps.writeAct({ kind: 'calm-reload-end', room: 'calm', who: r.who });
        return;
      } catch (err) {
        fault('calm', `reload ${r.who} attempt ${attempt}: ${err}`);
        deps.writeAct({ kind: 'calm-error', room: 'calm', who: r.who, detail: { attempt, error: redact(String(err), [deps.keys.secret]) } });
      }
    }
    // Nothing is excused from here on, except the ways of a person who is not there.
    if (deps.state.calmReloading === r.who) deps.state.calmReloading = null;
    deps.state.calmGone = [...(deps.state.calmGone ?? []), r.who];
    deps.writeAct({ kind: 'calm-reload-failed', room: 'calm', who: r.who });
  };

  let overloadActive = false;

  const startOverload = async (durationSec: number) => {
    if (overloadActive) return;
    overloadActive = true;
    restarted.clear();
    expectedExit.delete('overload');
    deps.state.overloadOn = true;
    deps.state.expectedPeopleByRoom.overload = deps.overload.people;
    deps.state.joinsSinceStart += deps.overload.people;
    activeRoom.set('overload', 'overload');
    deps.writeAct({ kind: 'overload-start', room: 'overload', people: deps.overload.people });
    try {
      await deps.overload.start(durationSec);
    } catch (err) {
      overloadActive = false;
      deps.state.overloadOn = false;
      deps.state.expectedPeopleByRoom.overload = 0;
      deps.state.joinsSinceStart = Math.max(0, deps.state.joinsSinceStart - deps.overload.people);
      fault('overload', err);
      activeRoom.delete('overload');
    }
  };

  const stopOverload = async () => {
    if (!overloadActive) return;
    overloadActive = false;
    expectedExit.add('overload');
    deps.state.overloadOn = false;
    deps.state.expectedPeopleByRoom.overload = 0;
    const drops = await deps.overload.stop();
    activeRoom.delete('overload');
    deps.writeAct({ kind: 'overload-stop', room: 'overload', people: 0, detail: { ...drops } });
  };

  return { runChurn, runOffice, runReload, startOverload, stopOverload, onContainerDied, fault, expectExit: (part: string) => void expectedExit.add(part) };
}
