import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { Outcome } from '../report';
import { BROKEN, CITA, MARK, run, second } from './bucket';
import { ana, ANA, cam, frame, objectName, picture, plainLog, seal, state, US } from './writer';

const one = [{ seq: 0, plain: second(0) }];
const verdict = (o: Outcome): [string, number] => [o.verdict, o.exit];
const hits = (o: Outcome, what: string): number => o.report.split('\n').filter((l) => l.startsWith(`  ${what}  `)).length;
/** What the report says after the title of a group. */
const against = (o: Outcome, title: string): string => o.report.split('\n').find((l) => l.startsWith(`${title}: `)) ?? '';
const NOT_PROVEN: [string, number] = ['NOT PROVEN', 2];

async function refusedBy(rule: number, outcome: Promise<Outcome>): Promise<void> {
  const got = await outcome;
  expect(verdict(got)).toEqual(NOT_PROVEN);
  expect(got.report).toContain(`rule ${rule} at offset`);
}

describe('objects with and without a row', () => {
  test('both are searched, and the report keeps them apart', async () => {
    const got = await run([...one, { seq: 1, plain: second(1, { video: MARK }), row: false }]);
    expect(verdict(got)).toEqual(['FOUND', 1]);
    expect(against(got, 'logs with a database row')).toContain('hits against: 0');
    expect(against(got, 'logs without a database row')).toContain('hits against: 1');
  });

  test('a recording of the key file without rows or without any object', async () => {
    const unread = await run(one, { rows: false });
    expect(verdict(unread)).toEqual(NOT_PROVEN);
    expect(unread.report).toContain('no rows given for this recording');
    const absent = await run(one, { also: { '019b5000-0000-7000-8000-000000000002': [] } });
    expect(verdict(absent)).toEqual(NOT_PROVEN);
    expect(absent.report).toContain('000000000002  no object of this recording');
  });

  test('without a row, pictures with no keyframe in front of them are no excuse', async () => {
    const inter = (flags: number) => plainLog(state({ us: US + 3_000_000, tracks: [cam(3, ANA)] }), frame(3, flags, US + 3_000_000, picture(false, BROKEN)), frame(3, 1, US + 3_100_000, picture(true)));
    for (const flags of [0, 2]) {
      const got = await run([...one, { seq: 3, plain: inter(flags), row: false }]);
      expect(verdict(got)).toEqual(NOT_PROVEN);
      expect(got.report).toContain('rule 14 at offset');
    }
  });

  test('a counted object that is not in the download, or whose times differ', async () => {
    const rows = [{ fence: 1, seq: 4, bytes: 1, sha256: '', firstUs: 0, lastUs: 0 }];
    expect((await run(one, { key: { rows } })).report).toContain('1-4 is not in the download');
    const sealed = await seal(second(0), objectName(0));
    const sha256 = createHash('sha256').update(sealed).digest('hex');
    await refusedBy(15, run(one, { key: { rows: [{ fence: 1, seq: 0, bytes: sealed.length, sha256, firstUs: US, lastUs: US }] } }));
  });
});

describe('allowed times', () => {
  const inside = { identity: ANA, connectionId: ana.conn, fromUs: US, toUs: US + 10_000_000 };
  const early = { ...inside, toUs: US + 150_000 };

  test('are judged on objects with a row, to the margin of the object', async () => {
    expect(verdict(await run(one, { allowed: [inside] }))).toEqual(['CLEAN', 0]);
    const got = await run(one, { allowed: [early] });
    expect(verdict(got)).toEqual(['FOUND', 1]);
    expect(got.report).toContain('rule 16');
  });

  test('are judged without a row too, with 3 s more after the end', async () => {
    const late = (at: number) => [...one, { seq: 9, plain: second(at), row: false }];
    const ends = [{ ...inside, toUs: US + 1_000_000 }];
    expect(verdict(await run(late(3), { allowed: ends }))).toEqual(['CLEAN', 0]);
    const after = await run(late(4), { allowed: ends });
    expect(verdict(after)).toEqual(['FOUND', 1]);
    expect(against(after, 'logs without a database row')).not.toContain('hits against: 0');
    // Before the start there is no margin beyond the clocks, and nobody is there without a time.
    expect(verdict(await run(late(3), { allowed: [{ ...inside, fromUs: US + 3_500_000 }] }))).toEqual(['FOUND', 1]);
    expect(verdict(await run([{ seq: 0, plain: second(0), row: false }], { allowed: [] }))).toEqual(['FOUND', 1]);
  });

  test('are missing: logs prove nothing, unless the scan is told so and says so', async () => {
    const missing = await run(one, { timesNotJudged: false });
    expect(verdict(missing)).toEqual(NOT_PROVEN);
    expect(missing.report).toContain('no allowed times given');
    const told = await run(one, { timesNotJudged: true });
    expect(verdict(told)).toEqual(['CLEAN', 0]);
    expect(told.report.split('\n').filter((l) => l.startsWith('times not judged')).length).toBe(1);
    expect((await run(one, { allowed: [inside] })).report).not.toContain('times not judged');
    // A log that does not open is one too, and a finished file has no such times.
    const files = { 'finished/a.webm': Buffer.from('1a45dfa380', 'hex') };
    expect((await run([], { timesNotJudged: false, files: { 'x.mlog': Buffer.from('x') } })).report).toContain('no allowed times given');
    expect((await run([], { timesNotJudged: false, files })).report).not.toContain('no allowed times given');
  });

  test('without rows they can not be judged', async () => {
    const got = await run(one, { allowed: [inside], rows: false });
    expect(verdict(got)).toEqual(NOT_PROVEN);
    expect(got.report).toContain('rule 16 can not be judged');
    // Outside even with the 3 s: that much is sure without a row.
    expect(verdict(await run(one, { allowed: [], rows: false }))).toEqual(['FOUND', 1]);
  });

  test('have the margin of the object, and the shift a test asks for', async () => {
    // The last picture is at 200 ms; the margin of the object is 0.4 ms.
    const to = (toUs: number) => ({ ...inside, toUs });
    expect(verdict(await run(one, { allowed: [to(US + 199_601)] }))).toEqual(['CLEAN', 0]);
    expect(verdict(await run(one, { allowed: [to(US + 199_600)] }))).toEqual(['FOUND', 1]);
    expect(verdict(await run(one, { allowed: [to(US + 150_000)], clockShiftMs: 50 }))).toEqual(['CLEAN', 0]);
  });

  test('can not be switched off by a clock error the object claims', async () => {
    const clock = (errUs: number) => ({ us: US, clock: { offsetUs: 0, errUs }, tracks: [cam(2, ANA)] });
    const late = (errUs: number) => [{ seq: 0, plain: plainLog(state(clock(errUs)), frame(2, 1, US + 1_500_000, picture(true))) }];
    const ends = { allowed: [{ ...inside, toUs: US + 100_000 }] };
    expect(verdict(await run(late(1_000_000), ends))).toEqual(['FOUND', 1]);
    await refusedBy(12, run(late(3_600_000_000), ends));
  });

  test('let a mark be there for the one who sends it, inside its time', async () => {
    const marked = { ...inside, marked: true };
    const objects = [{ seq: 0, plain: second(0, { video: MARK }) }];
    const got = await run(objects, { allowed: [marked] });
    expect(verdict(got)).toEqual(['CLEAN', 0]);
    expect(hits(got, 'magenta where it may be')).toBe(1);
    expect(verdict(await run(objects, { allowed: [inside] }))).toEqual(['FOUND', 1]);
    // Another connection or another person: the mark itself counts, whatever rule 16 says on top.
    expect(hits(await run(objects, { allowed: [{ ...marked, connectionId: 'PA_old' }] }), 'magenta')).toBe(1);
    expect(hits(await run(objects, { allowed: [inside, { ...marked, identity: CITA }] }), 'magenta')).toBe(1);
    expect(hits(await run(objects, { allowed: [{ ...marked, toUs: US + 150_000 }] }), 'magenta')).toBe(1);
    // Without a row an object gets 3 s past the end, and no more.
    const late = (at: number) => [{ seq: 1, plain: second(at, { video: MARK }), row: false }];
    const ends = { allowed: [{ ...marked, toUs: US + 1_000_000 }] };
    expect(verdict(await run(late(3), ends))).toEqual(['CLEAN', 0]);
    expect(verdict(await run(late(4), ends))).toEqual(['FOUND', 1]);
  });
});
