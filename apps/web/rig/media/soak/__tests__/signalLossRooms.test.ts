import { describe, expect, test } from 'bun:test';
import type { DriverLink } from '../../stack/driverLink.ts';
import type { SoakDocker } from '../docker.ts';
import { IpPool } from '../drivers.ts';
import { createRoomRunner } from '../rooms.ts';
import type { SamplerState } from '../sampler.ts';
import type { Act } from '../types.ts';

const cleo = { who: 'cleo', comesBack: true as const, startMs: 0, endMs: 60_000 };

interface Script {
  /** Seconds after the loss at which the client says `reconnected`; never when absent. */
  backAfter?: number;
  /** How far the clock of the page is ahead of the runner. */
  pageAheadMs?: number;
  /** When the client had said `reconnected` before this loss. */
  saidBeforeAt?: number;
  state?: () => string;
  simulate?: () => void;
  onPause?: (state: SamplerState) => void;
  linkPause?: boolean;
}

function run(script: Script) {
  let now = 0;
  const acts: Act[] = [];
  const asked: { cmd: string; needs: unknown }[] = [];
  const limits: (number | undefined)[] = [];
  const pauses: number[] = [];
  const state: SamplerState = {
    overloadOn: false, resting: false, calmReloading: null, officeCut: null,
    expectedPeopleByRoom: {}, joinsSinceStart: 0, returnsSinceStart: 0,
  };
  const pause = async (ms: number) => {
    pauses.push(ms);
    now += ms;
    script.onPause?.(state);
  };
  const runner = createRoomRunner({
    t0: 0,
    now: () => now,
    prefix: '10.0.0',
    serverIp: '10.0.0.10',
    keys: { key: 'rig', secret: 'topsecret-value' },
    docker: {} as SoakDocker,
    link: {
      waitFor: async () => {},
      tell: async (_who: string, cmd: string, needs: unknown, limitMs?: number) => {
        asked.push({ cmd, needs });
        if (cmd === 'look') limits.push(limitMs);
        if (cmd === 'simulate') script.simulate?.();
        return { state: cmd === 'look' ? script.state?.() ?? 'connected' : 'connected' };
      },
      pause,
    } as unknown as DriverLink,
    ips: new IpPool('10.0.0'),
    overload: { people: 7, start: async () => {}, stop: async () => ({ droppedUp: null, droppedDown: null, sentUp: null, sentDown: null }) },
    state,
    schedule: () => {},
    writeAct: (a) => acts.push({ t: now, ...a }),
    joinCalm: async () => {},
    saidAt: (who, name) => {
      if (who !== 'cleo' || name !== 'reconnected') return -Infinity;
      const back = script.backAfter !== undefined && now >= script.backAfter * 1000;
      return back ? script.backAfter! * 1000 + (script.pageAheadMs ?? 0) : script.saidBeforeAt ?? -Infinity;
    },
    ...(script.linkPause ? {} : { pause }),
    isDraining: () => false,
  });
  return { runner, acts, asked, limits, pauses, state };
}

const kinds = (acts: Act[]) => acts.map((a) => a.kind);

describe('losing the signalling', () => {
  test('only the signalling is lost, and the act says that the person comes back', async () => {
    const r = run({ backAfter: 2 });
    await r.runner.runReload(cleo);
    expect(r.asked[0]).toEqual({ cmd: 'simulate', needs: { scenario: 'signal-reconnect' } });
    expect(r.acts[0]!.detail).toEqual({ comesBack: true });
  });

  test('the start act says how far the loss is from a change of load', async () => {
    const r = run({ backAfter: 2 });
    await r.runner.runReload({ ...cleo, distanceMs: 90_000 });
    expect(r.acts[0]!.detail).toEqual({ comesBack: true, distanceMs: 90_000 });
  });

  test('waits, asking every 2 s, until the client is connected and has said that it is back', async () => {
    const r = run({ backAfter: 16 });
    await r.runner.runReload(cleo);
    expect(r.pauses).toEqual([2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000]);
    expect(r.asked.filter((a) => a.cmd === 'look')).toHaveLength(8);
    expect(kinds(r.acts)).toEqual(['calm-reload-start', 'calm-reload-end']);
    expect(r.acts.at(-1)!.detail).toEqual({ comesBack: true, seconds: 16 });
  });

  test('connected without having said so is not back, and after 60 s that is an error', async () => {
    const r = run({});
    await r.runner.runReload(cleo);
    expect(kinds(r.acts)).toEqual(['calm-reload-start', 'calm-error', 'calm-reload-end']);
    expect(r.acts[1]!.t).toBe(60_000);
    expect(r.acts.at(-1)!.detail).toEqual({ comesBack: true });
  });

  test('a page whose clock is 4 s behind or ahead has still said that it is back, at 6 s behind it has not', async () => {
    for (const pageAheadMs of [-4000, 4000]) {
      const r = run({ backAfter: 2, pageAheadMs });
      await r.runner.runReload(cleo);
      expect(kinds(r.acts)).toEqual(['calm-reload-start', 'calm-reload-end']);
    }
    const far = run({ backAfter: 2, pageAheadMs: -8000 });
    await far.runner.runReload(cleo);
    expect(kinds(far.acts)).toContain('calm-error');
  });

  test('what was said before this loss does not count, however close it was', async () => {
    const r = run({ saidBeforeAt: -3000 });
    await r.runner.runReload(cleo);
    expect(kinds(r.acts)).toContain('calm-error');
    const again = run({ saidBeforeAt: -3000, backAfter: 4 });
    await again.runner.runReload(cleo);
    expect(again.acts.at(-1)!.detail).toEqual({ comesBack: true, seconds: 4 });
  });

  test('back but not connected is an error', async () => {
    const r = run({ backAfter: 2, state: () => 'reconnecting' });
    await r.runner.runReload(cleo);
    expect(kinds(r.acts)).toContain('calm-error');
  });

  test('an error is written without secrets', async () => {
    const r = run({ simulate: () => { throw new Error('refused topsecret-value'); } });
    await r.runner.runReload(cleo);
    const error = String(r.acts[1]!.detail!.error);
    expect(error).toContain('refused');
    expect(error).not.toContain('topsecret-value');
    // A loss that could not even be asked for is an error at once.
    expect(r.pauses).toEqual([]);
  });

  test('one failed look does not end the wait', async () => {
    let looks = 0;
    const r = run({ backAfter: 4, state: () => { if (++looks === 1) throw new Error('page is busy'); return 'connected'; } });
    await r.runner.runReload(cleo);
    expect(kinds(r.acts)).toEqual(['calm-reload-start', 'calm-reload-end']);
    expect(r.acts.at(-1)!.detail).toEqual({ comesBack: true, seconds: 4 });
  });

  test('looks that fail to the end are an error after 60 s, with the last of them in its text', async () => {
    let looks = 0;
    const r = run({ state: () => { throw new Error(`no answer ${++looks} topsecret-value`); } });
    await r.runner.runReload(cleo);
    expect(kinds(r.acts)).toEqual(['calm-reload-start', 'calm-error', 'calm-reload-end']);
    expect(r.acts[1]!.t).toBe(60_000);
    const error = String(r.acts[1]!.detail!.error);
    expect(error).toContain(`no answer ${looks}`);
    expect(error).not.toContain('topsecret-value');
  });

  test('a look that hangs gets 5 s at most, and never more than is left of the 60 s', async () => {
    const r = run({});
    await r.runner.runReload(cleo);
    expect(r.limits[0]).toBe(5000);
    expect(r.limits.slice(-3)).toEqual([5000, 4000, 2000]);
  });

  test('takes away only its own mark', async () => {
    const r = run({ backAfter: 2, onPause: (state) => (state.calmReloading = 'ana') });
    await r.runner.runReload(cleo);
    expect(r.state.calmReloading).toBe('ana');
    const alone = run({ backAfter: 2 });
    await alone.runner.runReload(cleo);
    expect(alone.state.calmReloading).toBeNull();
  });

  test('pauses with the pause that ends when the run is stopped', async () => {
    const r = run({ backAfter: 4, linkPause: true });
    const done = r.runner.runReload(cleo);
    // The pause of the link needs no timer, so the whole wait is over before this turn of the loop ends.
    await new Promise((next) => setImmediate(next));
    expect(r.pauses).toEqual([2000, 2000]);
    await done;
  });

  test('a later reload that works takes the person back in', async () => {
    const r = run({});
    r.state.calmGone = ['ben', 'ana'];
    await r.runner.runReload({ who: 'ben', startMs: 0, endMs: 60_000 });
    expect(kinds(r.acts)).toEqual(['calm-reload-start', 'calm-reload-end']);
    expect(r.state.calmGone).toEqual(['ana']);
  });

  test('after the third failed try nothing is excused, and the person is marked as gone', async () => {
    const r = run({ simulate: () => {} });
    const acts = r.acts;
    const failing = createRoomRunner({
      t0: 0, prefix: '10.0.0', serverIp: '10.0.0.10', keys: { key: 'rig', secret: 'secret' },
      docker: {} as SoakDocker,
      link: { tell: async () => null, waitFor: async () => { throw new Error('page never came up'); } } as unknown as DriverLink,
      ips: new IpPool('10.0.0'),
      overload: { people: 7, start: async () => {}, stop: async () => ({ droppedUp: null, droppedDown: null, sentUp: null, sentDown: null }) },
      state: r.state, schedule: () => {}, writeAct: (a) => acts.push({ t: 0, ...a }),
      joinCalm: async () => {}, saidAt: () => -Infinity, isDraining: () => false,
    });
    await failing.runReload({ who: 'ben', startMs: 0, endMs: 60_000 });
    expect(kinds(acts).at(-1)).toBe('calm-reload-failed');
    expect(acts.at(-1)!.who).toBe('ben');
    expect(r.state.calmReloading).toBeNull();
    expect(r.state.calmGone).toEqual(['ben']);
  });
});
