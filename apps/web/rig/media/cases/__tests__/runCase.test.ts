import { describe, expect, test } from 'bun:test';
import type { RigEvent } from '../../types.ts';
import { told, notTold } from '../checks.ts';
import { neverRun, runCase } from '../runCase.ts';
import { NotTested, type Case, type Stage } from '../types.ts';
import { caseOf, madeUpRoom, state } from './made.ts';

const go = (which: Partial<Case>, events: RigEvent[] = [], breakIt = false, late = 0) => {
  const room = madeUpRoom(events, late);
  return runCase(caseOf(which), { ...room, breakIt }).then((result) => ({ result, calls: room.calls }));
};
const waits = async ({ step, until }: Stage) => {
  await step('something', () => Promise.resolve());
  await until('ben is told', 'ben', 500, told('ben', 'news'));
};
const holds = async ({ step, stays }: Stage) => {
  await step('something', () => Promise.resolve());
  await stays('it is quiet', 'ben', 500, notTold('ben', ['news']));
};

describe('a deadline', () => {
  test('is kept by what happened in time, however late the word of it is', async () => {
    expect((await go({ run: waits }, [state(1500, 'ben', 'news')], false, 1200)).result.result).toBe('pass');
  });

  test('is missed by what happened a moment later', async () => {
    const { result } = await go({ run: waits }, [state(1501, 'ben', 'news')]);
    expect(result.result).toBe('fail');
    expect(result.failure!.check).toBe('ben is told');
    expect(result.failure!.withinMs).toBe(500);
  });

  test('counts from the end of the network step, not from when the word of it came back', async () => {
    const run = async ({ step, until }: Stage) => {
      await step('a cut', () => Promise.resolve({ step: 'cut', start: 1000, end: 1200 }));
      await until('ben is told', 'ben', 500, told('ben', 'news'));
    };
    expect((await go({ run }, [state(1700, 'ben', 'news')])).result.result).toBe('pass');
    expect((await go({ run }, [state(1701, 'ben', 'news')])).result.result).toBe('fail');
  });

  test('of something that has to hold is waited for to the end', async () => {
    expect((await go({ run: holds }, [state(1500, 'ben', 'news')])).result.result).toBe('fail');
    expect((await go({ run: holds }, [state(1500, 'ben', 'news')], false, 1200)).result.result).toBe('fail');
    expect((await go({ run: holds }, [state(1501, 'ben', 'news')])).result.result).toBe('pass');
  });

  test('ends the wait for an answer', async () => {
    const run = async ({ step, asks }: Stage) => {
      await step('something', () => Promise.resolve());
      await asks('it is right', 'ben', 1000, () => Promise.resolve(['it is not']));
    };
    expect((await go({ run })).result.failure!.came).toEqual(['it is not']);
  });
});

test('something nobody can read fails a check of any kind, by its name', async () => {
  const came = ['the server sent ben text that are no message'];
  const events = [state(1200, 'ben', 'signal.unreadable', { kind: 'text', length: 4 }), state(1300, 'ben', 'news')];
  const asked = async ({ step, asks }: Stage) => {
    await step('something', () => Promise.resolve());
    await asks('it is right', 'ben', 1000, () => Promise.resolve([]));
    await asks('it is still right', 'ben', 1000, () => Promise.resolve([]));
  };
  const quiet = async ({ step, stays }: Stage) => {
    await step('something', () => Promise.resolve());
    await stays('it is quiet', 'ben', 500, () => []);
  };
  for (const run of [waits, quiet]) expect((await go({ run }, events)).result.failure!.came).toEqual(came);
  expect((await go({ run: asked }, events.map((e) => ({ ...e, t: 1000 })))).result.failure!.came).toEqual(came);
});

test('what the case before left behind is not seen', async () => {
  const run = async ({ step, until }: Stage) => {
    await step('something', () => Promise.resolve());
    await until('nothing is left', 'ben', 500, ({ events }) => events.map(({ t }) => String(t)));
  };
  expect((await go({ run }, [state(999, 'ben', 'news')])).result.result).toBe('pass');
});

test('news from before the step does not count for it', async () => {
  expect((await go({ run: waits }, [state(999, 'ben', 'news')])).result.result).toBe('fail');
});

test('a command that fails is a failure of the step it was in, and "not tested" is neither pass nor fail', async () => {
  const failing = await go({ run: ({ step }) => step('ben joins', () => Promise.reject(new Error('"join" for ben: refused'))) });
  expect(failing.result.failure!.step).toBe('ben joins');
  expect(failing.result.failure!.came).toEqual(['"join" for ben: refused']);
  const skipped = await go({ run: () => Promise.reject(new NotTested('no H.264 here')) });
  expect(skipped.result.result).toBe('not-tested');
  expect(skipped.result.reason).toBe('no H.264 here');
});

test('pages leave after a good case and load again after a failed one', async () => {
  const enter = ({ enter: into }: Stage) => into(['ana'], []);
  expect((await go({ run: enter })).calls).toEqual(['ana join', 'ana leave']);
  const failed = await go({ run: (stage) => enter(stage).then(() => waits(stage)) });
  expect(failed.calls).toEqual(['ana join', 'ana reload']);
});

describe('broken on purpose', () => {
  const news = [state(1000, 'ben', 'news')];
  const drop = (e: RigEvent) => (e.k === 'state' && e.name === 'news' ? null : e);
  const broken = (more: Partial<Case['broken']>) => ({ what: 'no news', fails: 'ben is told', ...more });

  test('a case passes when the named check fails', async () => {
    expect((await go({ run: waits, broken: broken({ event: drop }) }, news, true)).result.result).toBe('pass');
  });

  test('without --break nothing is broken', async () => {
    const { result } = await go({ run: waits, broken: broken({ event: drop }) }, news);
    expect(result.result).toBe('pass');
    expect(result.broken === undefined).toBe(true);
  });

  test('a check that does not notice it is a failure', async () => {
    const { result } = await go({ run: holds, broken: broken({ event: drop }) }, news, true);
    expect(result.result).toBe('fail');
    expect(result.reason).toBe('nothing failed, and "ben is told" had to');
  });

  test('another check that fails proves nothing', async () => {
    const { result } = await go({ run: waits, broken: broken({ event: drop, fails: 'something else' }) }, news, true);
    expect(result.reason).toBe('"ben is told" failed, and "something else" had to');
  });

  test('a way that never happened proves nothing, whether an event or a step', async () => {
    for (const more of [{ event: drop }, { step: 'a step that is not there' }]) {
      const { result } = await go({ run: waits, broken: broken(more) }, [], true);
      expect(result.result).toBe('fail');
      expect(result.reason!).toContain('never happened');
    }
  });

  test('a step is replaced', async () => {
    const did: string[] = [];
    const run = ({ step }: Stage) => step('do it', async () => void did.push('right'));
    await go({ run, broken: broken({ step: 'do it', instead: async () => void did.push('wrong') }) }, [], true);
    expect(did).toEqual(['wrong']);
  });
});

test('a network step that a failed case left open is ended before the next case, and one it ended is not ended again', async () => {
  const run = (close: boolean) => async ({ step, begin, until }: Stage) => {
    await step('a tenth is lost', async () => {
      const end = await begin('loss10');
      if (close) await end();
    });
    await until('ben is told', 'ben', 500, told('ben', 'news'));
  };
  expect((await go({ run: run(false) })).calls).toEqual(['begin loss10', 'end loss10']);
  expect((await go({ run: run(true) })).calls).toEqual(['begin loss10', 'end loss10']);
});

test('a case without a stack is not tested, with the reason', () => {
  const { result, reason } = neverRun('one', 'there is no recipe');
  expect([result, reason]).toEqual(['not-tested', 'there is no recipe']);
});
