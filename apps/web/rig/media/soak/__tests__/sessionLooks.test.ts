import { describe, expect, test } from 'bun:test';
import type { PersonView } from '../../driver/protocol.ts';
import type { DriverLink } from '../../stack/driverLink.ts';
import type { SamplerState } from '../sampler.ts';
import { createSessionLooks, type SessionLine } from '../sessions.ts';

const cleo: PersonView = { identity: 'cleo', sid: 'PA_1', tracks: [{ source: 'camera', sid: 'TR_1', muted: false }] };
const kept = { sid: 'PA_1', tracks: [{ source: 'camera', sid: 'TR_1' }] };

function looks(answer: (who: string) => Promise<{ me: PersonView; others: PersonView[] }>) {
  const lines: SessionLine[] = [];
  const asked: [string, number | undefined][] = [];
  const state: SamplerState = {
    overloadOn: false, resting: false, calmReloading: null, officeCut: null,
    expectedPeopleByRoom: {}, joinsSinceStart: 0, returnsSinceStart: 0,
  };
  let over = false;
  const round = createSessionLooks({
    link: { tell: (who: string, _cmd: string, _needs: unknown, ms?: number) => (asked.push([who, ms]), answer(who)) } as unknown as DriverLink,
    stays: 'cleo',
    others: ['ana', 'ben'],
    state,
    now: () => 7,
    isOver: () => over,
    write: (line) => lines.push(line),
  });
  return { round, lines, asked, state, end: () => (over = true) };
}

const fine = async (who: string) =>
  who === 'cleo' ? { me: cleo, others: [] } : { me: { identity: who, sid: who, tracks: [] }, others: [cleo] };

describe('looks at the person who stays', () => {
  test('asks cleo and one other, in turns, for at most 5 s each, and keeps ids only', async () => {
    const r = looks(fine);
    await r.round();
    await r.round();
    expect(r.asked).toEqual([['cleo', 5000], ['ana', 5000], ['cleo', 5000], ['ben', 5000]]);
    expect(r.lines.slice(0, 2)).toEqual([
      { t: 7, k: 'self', who: 'cleo', me: kept },
      { t: 7, k: 'seen', who: 'ana', seen: kept },
    ]);
  });

  test('leaves out who is loading the page and who never came back', async () => {
    const r = looks(fine);
    r.state.calmReloading = 'ana';
    await r.round();
    r.state.calmReloading = null;
    r.state.calmGone = ['ben'];
    await r.round();
    await r.round();
    expect(r.asked.map(([who]) => who).filter((who) => who !== 'cleo')).toEqual(['ben', 'ana', 'ana']);
  });

  test('a look that fails is a line without an id, and a person not seen is null', async () => {
    const failed = looks(async () => { throw new Error('no answer'); });
    await failed.round();
    expect(failed.lines).toEqual([{ t: 7, k: 'self', who: 'cleo' }, { t: 7, k: 'seen', who: 'ana' }]);
    const alone = looks(async () => ({ me: cleo, others: [] }));
    await alone.round();
    expect(alone.lines[1]).toEqual({ t: 7, k: 'seen', who: 'ana', seen: null });
  });

  test('does not start a round beside one that is waiting, and writes nothing after the leaving', async () => {
    const waiting: (() => void)[] = [];
    const r = looks((who) => new Promise((done) => waiting.push(() => void fine(who).then(done))));
    const first = r.round();
    const beside = r.round();
    expect(r.asked).toHaveLength(2);
    r.end();
    for (const answer of waiting) answer();
    await Promise.all([first, beside]);
    expect(r.lines).toHaveLength(0);
    await r.round();
    expect(r.asked).toHaveLength(2);
  });
});
