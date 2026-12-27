import { describe, expect, test } from 'bun:test';
import type { DriverLink } from '../../stack/driverLink.ts';
import type { Shaper } from '../../stack/shaper.ts';
import type { SoakDocker } from '../docker.ts';
import { createOverloadController, IpPool } from '../drivers.ts';
import { CLIENT_LOG_CHARS, createRoomRunner } from '../rooms.ts';
import type { SamplerState } from '../sampler.ts';
import type { Act } from '../types.ts';

function fakeDocker(onStart: (part: string) => Promise<void>, logsByPart: Record<string, string> = {}) {
  const removed: string[] = [];
  const started: string[] = [];
  const restarted: string[] = [];
  const docker = {
    startCapped: async (spec: { part: string }) => {
      started.push(spec.part);
      await onStart(spec.part);
    },
    stop: async () => {},
    kill: async () => {},
    rm: async (part: string) => {
      removed.push(part);
    },
    disconnect: async () => {},
    connect: async () => {},
    restart: async (part: string) => {
      restarted.push(part);
    },
    tailLogs: async (part: string) => logsByPart[part] ?? '',
  } as unknown as SoakDocker;
  return { docker, removed, started, restarted };
}

function fakeState(): SamplerState {
  return {
    overloadOn: false,
    resting: false,
    calmReloading: null,
    officeCut: null,
    expectedPeopleByRoom: {},
    joinsSinceStart: 0,
    returnsSinceStart: 0,
  };
}

describe('failed container starts', () => {
  test('overload resets running and ends shaping when start fails, so next period starts', async () => {
    let starts = 0;
    let shapesEnded = 0;
    const { docker, started, removed } = fakeDocker(async () => {
      starts++;
      if (starts === 1) throw new Error('docker run failed');
    });
    const shaper = {
      begin: async () => async () => {
        shapesEnded++;
        return { step: 'rate400', start: 0, end: 1 };
      },
      hold: async () => ({ step: 'rate400', start: 0, end: 1 }),
    } as unknown as Shaper;
    const overload = createOverloadController({
      docker,
      shaper,
      serverIp: '10.0.0.10',
      keys: { key: 'rig', secret: 'secret' },
    });

    await expect(overload.start(60)).rejects.toThrow('docker run failed');
    expect(shapesEnded).toBe(1);
    expect(removed).toContain('overload');

    await overload.start(60);
    expect(started).toEqual(['overload', 'overload']);
  });

  test('room runner clears state, removes container, writes failed act, and clears stale expectedExit', async () => {
    const acts: Act[] = [];
    const state = fakeState();
    let fail = true;
    const { docker, removed, restarted } = fakeDocker(async () => {
      if (fail) throw new Error('docker run failed');
    });
    const overload = {
      people: 7,
      start: async () => {
        if (fail) throw new Error('overload start boom');
      },
      stop: async () => ({ droppedUp: null, droppedDown: null, sentUp: null, sentDown: null }),
    };
    const runner = createRoomRunner({
      t0: 1000,
      prefix: '10.0.0',
      serverIp: '10.0.0.10',
      keys: { key: 'rig', secret: 'secret' },
      docker,
      link: {} as DriverLink,
      ips: new IpPool('10.0.0'),
      overload,
      state,
      schedule: () => {},
      writeAct: (a) => acts.push({ t: 1000, ...a }),
      joinCalm: async () => {},
      isDraining: () => false,
    });

    await runner.runChurn({
      group: 'churn-1', room: 'churn-1', startMs: 0, endMs: 30_000,
      mode: 'leave', returns: false, returnAfterMs: 0, videoPubs: 1, audioPubs: 1, subs: 1,
    });
    expect(state.expectedPeopleByRoom['churn-1']).toBe(0);
    expect(state.joinsSinceStart).toBe(0);
    expect(removed).toContain('churn-1');
    expect(acts.some((a) => a.kind === 'churn-failed' && a.room === 'churn-1')).toBe(true);
    expect(acts.some((a) => a.kind === 'rig-fault' && a.room === 'churn-1')).toBe(true);

    await runner.runOffice({
      hour: 1, room: 'office-1', joinMs: 0, cutMs: 15_000, returns: true, returnAfterMs: 12_000, endMs: 72_000, size: 15,
    });
    expect(state.expectedPeopleByRoom['office-1']).toBe(0);
    expect(state.joinsSinceStart).toBe(0);
    expect(removed).toContain('office-1');
    expect(acts.some((a) => a.kind === 'office-failed' && a.room === 'office-1')).toBe(true);

    // Failed overload clears state; a subsequent start clears any stale expectedExit from an earlier stop.
    await runner.startOverload(60);
    expect(state.overloadOn).toBe(false);
    expect(state.expectedPeopleByRoom.overload).toBe(0);
    expect(state.joinsSinceStart).toBe(0);

    fail = false;
    await runner.startOverload(60);
    await runner.stopOverload(); // puts 'overload' into expectedExit because container is already gone
    await runner.startOverload(60);
    const faultsBefore = acts.filter((a) => a.kind === 'rig-fault' && a.room === 'overload').length;
    await runner.onContainerDied('overload');
    expect(acts.filter((a) => a.kind === 'rig-fault' && a.room === 'overload').length).toBe(faultsBefore + 1);

    // Exiting a tc-* sidecar records a rig-fault on room 'overload'.
    await runner.onContainerDied('tc-server');
    expect(acts.filter((a) => a.kind === 'rig-fault' && a.room === 'overload').length).toBe(faultsBefore + 2);
    // It is started again once per part and overload period.
    expect(restarted).toEqual(['tc-server']);
    await runner.onContainerDied('tc-server');
    expect(restarted).toEqual(['tc-server']);
    // In the next overload period, the same shaper may be started again once.
    await runner.stopOverload();
    await runner.startOverload(60);
    await runner.onContainerDied('tc-server');
    expect(restarted).toEqual(['tc-server', 'tc-server']);
    await runner.onContainerDied('tc-server');
    expect(restarted).toEqual(['tc-server', 'tc-server']);
  });

  test('early lk exit records redacted last log line capped at 200 characters', async () => {
    const acts: Act[] = [];
    const state = fakeState();
    const longTail = `fatal secret=topsecret-value ${'x'.repeat(250)}`;
    const { docker } = fakeDocker(async () => {}, { 'churn-9': `first line\n${longTail}\n   \n` });
    const runner = createRoomRunner({
      t0: 1000,
      now: () => 5000,
      prefix: '10.0.0',
      serverIp: '10.0.0.10',
      keys: { key: 'rig', secret: 'topsecret-value' },
      docker,
      link: {} as DriverLink,
      ips: new IpPool('10.0.0'),
      overload: {
        people: 7,
        start: async () => {},
        stop: async () => ({ droppedUp: null, droppedDown: null, sentUp: null, sentDown: null }),
      },
      state,
      schedule: () => {},
      writeAct: (a) => acts.push({ t: 5000, ...a }),
      joinCalm: async () => {},
      isDraining: () => false,
    });
    await runner.runChurn({
      group: 'churn-9', room: 'churn-9', startMs: 0, endMs: 30_000,
      mode: 'leave', returns: false, returnAfterMs: 0, videoPubs: 1, audioPubs: 1, subs: 1,
    });
    await runner.onContainerDied('churn-9');
    const fault = acts.find((a) => a.kind === 'rig-fault' && a.room === 'churn-9');
    expect(fault?.detail?.lkExit).toBe(true);
    const lastLog = fault?.detail?.lastLog as string;
    expect(lastLog).toContain('fatal');
    expect(lastLog).not.toContain('topsecret-value');
    expect(lastLog.length).toBeLessThanOrEqual(200);
  });

  test('the log of a load client is kept without secrets before its container goes, and a failed save does not keep the container', async () => {
    const acts: Act[] = [];
    const order: string[] = [];
    const saved: Record<string, string> = {};
    const later: (() => Promise<void> | void)[] = [];
    const token = `${'eyJhbGciOiJIUzI1NiJ9'}.${'eyJzdWIiOiJwdWJfMCJ9'}.${'c2lnbmF0dXJlLW9mLXRoZS1yaWc'}`;
    // The token lies across the cut: cutting first would leave a half that no longer looks like one.
    const text = `timed out topsecret-value ${'x'.repeat(CLIENT_LOG_CHARS - 60)} ${token} ${'y'.repeat(500)}`;
    const { docker, removed } = fakeDocker(async () => {}, { 'churn-1': text, 'office-1': 'left after 5 s', 'churn-2': 'full disk' });
    const rm = docker.rm;
    docker.rm = async (part) => { order.push(`rm ${part}`); await rm(part); };
    const runner = createRoomRunner({
      t0: 0,
      now: () => 0,
      prefix: '10.0.0',
      serverIp: '10.0.0.10',
      keys: { key: 'rig', secret: 'topsecret-value' },
      docker,
      link: {} as DriverLink,
      ips: new IpPool('10.0.0'),
      overload: { people: 7, start: async () => {}, stop: async () => ({ droppedUp: null, droppedDown: null, sentUp: null, sentDown: null }) },
      state: fakeState(),
      schedule: (_ms, run) => { later.push(run); },
      writeAct: (a) => acts.push({ t: 0, ...a }),
      joinCalm: async () => {},
      saidAt: () => 0,
      isDraining: () => false,
      saveClientLog: (part, kept) => {
        if (part === 'churn-2') throw new Error('no space left');
        order.push(`save ${part}`);
        saved[part] = kept;
      },
    });
    for (const [group, mode] of [['churn-1', 'kill'], ['churn-2', 'leave']] as const) {
      await runner.runChurn({ group, room: group, startMs: 0, endMs: 30_000, mode, returns: false, returnAfterMs: 0, videoPubs: 1, audioPubs: 1, subs: 1 });
    }
    await runner.runOffice({ hour: 1, room: 'office-1', joinMs: 0, cutMs: 15_000, returns: false, returnAfterMs: 0, endMs: 72_000, size: 15 });
    while (later.length > 0) await later.shift()?.();

    expect(order.slice(0, 2)).toEqual(['save churn-1', 'rm churn-1']);
    expect(saved['churn-1']).toStartWith('timed out');
    expect(saved['churn-1']?.length).toBe(CLIENT_LOG_CHARS);
    expect(saved['churn-1']).not.toContain('topsecret-value');
    expect(saved['churn-1']).not.toContain('eyJ');
    expect(saved['office-1']).toBe('left after 5 s');
    expect(removed.toSorted()).toEqual(['churn-1', 'churn-2', 'office-1']);
    expect(acts.filter((a) => a.kind === 'client-log-lost').map((a) => a.detail?.part)).toEqual(['churn-2']);
  });

  test('a person who comes back is not loaded or joined again, and one who does not is told and no longer excused', async () => {
    const acts: Act[] = [];
    const told: string[] = [];
    const state = fakeState();
    let after = 'connected';
    let now = 0;
    const { docker } = fakeDocker(async () => {});
    const runner = createRoomRunner({
      t0: 0,
      now: () => now,
      prefix: '10.0.0',
      serverIp: '10.0.0.10',
      keys: { key: 'rig', secret: 'secret' },
      docker,
      link: { tell: async (_who: string, cmd: string) => { told.push(cmd); return { state: after }; } } as unknown as DriverLink,
      ips: new IpPool('10.0.0'),
      overload: { people: 7, start: async () => {}, stop: async () => ({ droppedUp: null, droppedDown: null, sentUp: null, sentDown: null }) },
      state,
      schedule: () => {},
      writeAct: (a) => acts.push({ t: 0, ...a }),
      joinCalm: async () => { told.push('join'); },
      saidAt: () => now,
      pause: async (ms) => { now += ms; },
      isDraining: () => false,
    });
    const cleo = { who: 'cleo', comesBack: true as const, startMs: 0, endMs: 60_000 };

    await runner.runReload(cleo);
    expect(told).toEqual(['simulate', 'look']);
    expect(acts.map((a) => a.kind)).toEqual(['calm-reload-start', 'calm-reload-end']);

    after = 'disconnected';
    await runner.runReload(cleo);
    expect(acts.slice(2).map((a) => a.kind)).toEqual(['calm-reload-start', 'calm-error', 'calm-reload-end']);
    expect(state.calmReloading).toBeNull();
  });

  test('reload retries full reload-wait-join cycle up to 3 times and ends the excuse if all fail', async () => {
    const acts: Act[] = [];
    const state = fakeState();
    let reloads = 0;
    let waits = 0;
    let joins = 0;
    const { docker } = fakeDocker(async () => {});
    const runner = createRoomRunner({
      t0: 0,
      prefix: '10.0.0',
      serverIp: '10.0.0.10',
      keys: { key: 'rig', secret: 'secret' },
      docker,
      link: {
        tell: async (_who: string, cmd: string) => {
          if (cmd === 'reload') reloads++;
          return null;
        },
        waitFor: async () => {
          waits++;
          if (waits === 1) throw new Error('page timed out');
        },
      } as unknown as DriverLink,
      ips: new IpPool('10.0.0'),
      overload: {
        people: 7,
        start: async () => {},
        stop: async () => ({ droppedUp: null, droppedDown: null, sentUp: null, sentDown: null }),
      },
      state,
      schedule: () => {},
      writeAct: (a) => acts.push({ t: 0, ...a }),
      joinCalm: async () => {
        joins++;
        if (joins === 1) throw new Error('join boom 1');
      },
      isDraining: () => false,
    });

    await runner.runReload({ who: 'ana', startMs: 0, endMs: 60_000 });
    expect(reloads).toBe(3);
    expect(waits).toBe(3);
    expect(joins).toBe(2);
    expect(state.calmReloading).toBeNull();
    expect(acts.filter((a) => a.kind === 'rig-fault' && a.room === 'calm').length).toBe(2);
    expect(acts.some((a) => a.kind === 'calm-reload-end' && a.who === 'ana')).toBe(true);

    // When all 3 tries fail at waitFor, the excuse ends and no calm-reload-end is written.
    const acts2: Act[] = [];
    const state2 = fakeState();
    let reloads2 = 0;
    const runner2 = createRoomRunner({
      t0: 0,
      prefix: '10.0.0',
      serverIp: '10.0.0.10',
      keys: { key: 'rig', secret: 'secret' },
      docker,
      link: {
        tell: async () => { reloads2++; return null; },
        waitFor: async () => { throw new Error('page never came up'); },
      } as unknown as DriverLink,
      ips: new IpPool('10.0.0'),
      overload: {
        people: 7,
        start: async () => {},
        stop: async () => ({ droppedUp: null, droppedDown: null, sentUp: null, sentDown: null }),
      },
      state: state2,
      schedule: () => {},
      writeAct: (a) => acts2.push({ t: 0, ...a }),
      joinCalm: async () => {},
      isDraining: () => false,
    });
    await runner2.runReload({ who: 'ben', startMs: 0, endMs: 60_000 });
    expect(reloads2).toBe(3);
    expect(state2.calmReloading).toBeNull();
    expect(acts2.filter((a) => a.kind === 'rig-fault' && a.room === 'calm').length).toBe(3);
    expect(acts2.some((a) => a.kind === 'calm-reload-end')).toBe(false);
  });
});
