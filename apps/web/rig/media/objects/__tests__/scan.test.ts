import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { parseRange } from '../inputs';
import type { Outcome } from '../report';
import { BROKEN, cita, CITA, MARK, run, second, STOPPED } from './bucket';
import { ana, ANA, event, frame, mic, objectName, pathOf, picture, plainLog, record, seal, sound, state, US } from './writer';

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

describe('a bucket', () => {
  test('clean: everything opened, decoded and searched', async () => {
    const got = await run([...one, { seq: 1, plain: second(1) }]);
    expect(verdict(got)).toEqual(['CLEAN', 0]);
    expect(got.report).toContain('000000.mlog  ');
    expect(got.report).toContain('log, row  checked: stored bytes and name, opened, parsed, 2 of 2 pictures, 2 of 2 sound packets');
    expect(got.report).toContain('2 objects (0 without a row), 4 pictures and 4 sound');
  });

  test('a mark in one picture only', async () => {
    const got = await run([{ seq: 0, plain: second(0, { video: MARK }) }]);
    expect(verdict(got)).toEqual(['FOUND', 1]);
    expect([hits(got, 'magenta'), hits(got, 'tone'), hits(got, 'text')]).toEqual([1, 0, 0]);
  });

  test('a burst of 40 ms only', async () => {
    const got = await run([{ seq: 0, plain: second(0, { sound: [0, MARK, MARK, 0] }) }]);
    expect(verdict(got)).toEqual(['FOUND', 1]);
    expect([hits(got, 'magenta'), hits(got, 'text')]).toEqual([0, 0]);
    expect(hits(got, 'tone')).toBeGreaterThan(0);
  });

  test('a name only, never printed', async () => {
    const join = [event(US + 300_000, 'join', cita), event(US + 400_000, 'leave', { id: CITA })];
    const got = await run([{ seq: 0, plain: second(0, { extra: join }) }]);
    expect(verdict(got)).toEqual(['FOUND', 1]);
    expect([hits(got, 'magenta'), hits(got, 'tone')]).toEqual([0, 0]);
    expect(got.report).toContain('string 1 as UTF-8');
    expect(got.report.includes('Cita')).toBe(false);
  });

  test('a string in a stored name or in the bytes of another file', async () => {
    const byName = await run(one, { files: { 'finished/Cita Lestari.mp4': Buffer.from('\0\0\0\x18ftypisom') } });
    expect(byName.report).toContain('in the name');
    const inside = Buffer.from(`\0\0\0\x18ftypisom${Buffer.from(cita.conn, 'utf16le').toString('latin1')}`, 'latin1');
    expect((await run(one, { files: { 'finished/a.mp4': inside } })).report).toContain('UTF-16LE');
  });

  test('wrong key, one flipped byte, another sequence number', async () => {
    await refusedBy(3, run(one, { key: { master: new Uint8Array(32) } }));
    const flip = (sealed: Buffer) => Buffer.from(sealed.map((b, i) => (i === 50 ? b ^ 1 : b)));
    await refusedBy(3, run(one, { rows: false, tamper: flip }));
    await refusedBy(1, run(one, { tamper: flip }));
    const moved = await seal(second(0), objectName(0));
    await refusedBy(3, run(one, { files: { [pathOf(objectName(7))]: moved } }));
  });

  test('one byte left over, an unknown record', async () => {
    const body = second(0).subarray(0, -32);
    const longer = Buffer.concat([body, Buffer.from([0])]);
    await refusedBy(5, run([{ seq: 0, plain: Buffer.concat([longer, createHash('sha256').update(longer).digest()]) }]));
    await refusedBy(6, run([{ seq: 0, plain: second(0, { extra: [record(9, Buffer.from('x'))] }) }]));
  });

  test('nothing to scan, an unknown kind, an open upload, no key', async () => {
    expect((await run([])).report).toContain('nothing was scanned');
    expect(verdict(await run(one, { files: { 'blobs/0001': Buffer.from('hello') } }))).toEqual(NOT_PROVEN);
    const part = (await seal(second(0), objectName(0))).subarray(0, 100);
    const got = await run(one, { openUploads: { '0001.part': part } });
    expect(verdict(got)).toEqual(NOT_PROVEN);
    expect(got.report).toContain('open-upload:0001.part');
    expect(verdict(await run(one, { openUploads: {} }))).toEqual(['CLEAN', 0]);
    const hollow = await run(one, { files: { 'finished/hollow.mp4': Buffer.from('\0\0\0\x18ftypisom') } });
    expect(hollow.report).toContain('without picture and sound');
  });

  test('a track that is named and gave nothing', async () => {
    const got = await run([{ seq: 0, plain: plainLog(state({ tracks: [mic(1, ANA)] }), event(US + 1, 'untrack', { n: 1 })) }]);
    expect(verdict(got)).toEqual(NOT_PROVEN);
    expect(got.report).toContain('track 1 is empty');
  });
});

describe('frames that do not decode', () => {
  test('fail the scan', async () => {
    for (const plain of [second(0, { video: BROKEN }), second(0, { sound: [0, BROKEN] })]) {
      const got = await run([{ seq: 0, plain }]);
      expect(verdict(got)).toEqual(NOT_PROVEN);
      expect(got.report).toContain('does not decode');
    }
  });

  test('are counted and printed after a marked loss', async () => {
    const got = await run([{ seq: 0, plain: second(0, { video: BROKEN, sound: [0, BROKEN], lost: true }) }]);
    expect(verdict(got)).toEqual(['CLEAN', 0]);
    expect(got.report).toContain('frames after a marked loss that did not decode:');
    expect(got.report).toContain('000000.mlog  2');
  });

  test('are excused up to the next keyframe, for sound only next to the mark', async () => {
    const at = (ms: number) => US + ms * 1000;
    const log = (...records: Uint8Array[]) => [{ seq: 0, plain: plainLog(state(), frame(1, 0, at(0), sound()), frame(2, 1, at(0), picture(true)), ...records) }];
    const lost = frame(2, 2, at(100), picture(false, BROKEN));
    const next = frame(2, 0, at(200), picture(false, BROKEN));
    const excused = await run(log(lost, next));
    expect(verdict(excused)).toEqual(['CLEAN', 0]);
    expect(excused.report).toContain('000000.mlog  2');
    expect(verdict(await run(log(lost, next, frame(2, 1, at(300), picture(true, BROKEN)))))).toEqual(NOT_PROVEN);
    const quiet = (flags: number, ms: number) => frame(1, flags, at(ms), sound(BROKEN));
    expect(verdict(await run(log(quiet(2, 100), quiet(0, 120))))).toEqual(['CLEAN', 0]);
    expect(verdict(await run(log(quiet(2, 100), quiet(0, 120), quiet(0, 140))))).toEqual(NOT_PROVEN);
  });

  test('never excuse a stopped decoder or a track that gave nothing', async () => {
    const at = (ms: number) => US + ms * 1000;
    const log = (...records: Uint8Array[]) => [{ seq: 0, plain: plainLog(state(), frame(1, 0, at(0), sound()), ...records) }];
    const stopped = await run(log(frame(2, 1, at(0), picture(true)), frame(2, 2, at(100), picture(false, STOPPED))));
    expect(verdict(stopped)).toEqual(NOT_PROVEN);
    expect(stopped.report).toContain('stopped');
    const nothing = await run(log(frame(2, 3, at(0), picture(true, BROKEN))));
    expect(verdict(nothing)).toEqual(NOT_PROVEN);
    expect(nothing.report).toContain('nothing of a video track decodes');
  });

  test('a missing sequence number alone is no loss and no failure', async () => {
    expect(verdict(await run([...one, { seq: 2, plain: second(2) }]))).toEqual(['CLEAN', 0]);
    expect(verdict(await run([...one, { seq: 2, plain: second(2, { video: BROKEN }) }]))).toEqual(NOT_PROVEN);
  });
});

describe('objects with and without a row', () => {
  test('both are searched, and the report keeps them apart', async () => {
    const got = await run([...one, { seq: 1, plain: second(1, { video: MARK }), row: false }]);
    expect(verdict(got)).toEqual(['FOUND', 1]);
    expect(against(got, 'logs with a database row')).toContain('hits against: 0');
    expect(against(got, 'logs without a database row')).toContain('hits against: 1');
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

  test('are judged on objects with a row only', async () => {
    expect(verdict(await run(one, { allowed: [inside] }))).toEqual(['CLEAN', 0]);
    const got = await run(one, { allowed: [early] });
    expect(verdict(got)).toEqual(['FOUND', 1]);
    expect(got.report).toContain('rule 16');
    expect(verdict(await run([{ seq: 0, plain: second(0), row: false }], { allowed: [early] }))).toEqual(['CLEAN', 0]);
  });

  test('without rows they can not be judged', async () => {
    const got = await run(one, { allowed: [inside], rows: false });
    expect(verdict(got)).toEqual(NOT_PROVEN);
    expect(got.report).toContain('rule 16 can not be judged');
  });

  test('have the margin of the object, and the shift a test asks for', async () => {
    // The last picture is at 200 ms; the margin of the object is 0.4 ms.
    const to = (toUs: number) => ({ ...inside, toUs });
    expect(verdict(await run(one, { allowed: [to(US + 199_601)] }))).toEqual(['CLEAN', 0]);
    expect(verdict(await run(one, { allowed: [to(US + 199_600)] }))).toEqual(['FOUND', 1]);
    expect(verdict(await run(one, { allowed: [to(US + 150_000)], clockShiftMs: 50 }))).toEqual(['CLEAN', 0]);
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

describe('a run that has to find the marks', () => {
  const marked = (at: number) => ({ seq: at, plain: second(at, { video: MARK, sound: [MARK, MARK] }) });
  const range = (from: number, to: number) => [parseRange(`${US + from * 1_000_000}..${US + to * 1_000_000}`)];

  test('ends with 0 when every window of 5 s holds both', async () => {
    const got = await run([marked(0), marked(4), marked(8)], { expect: range(0, 12) });
    expect(verdict(got)).toEqual(['FOUND', 0]);
    expect(got.report).toContain('magenta: in every 5 s');
  });

  test('proves nothing with a hole, a missing kind or a problem', async () => {
    const hole = await run([marked(0), marked(8)], { expect: range(0, 9) });
    expect(verdict(hole)).toEqual(NOT_PROVEN);
    expect(hole.report).toContain('magenta: missing from');
    const pictureOnly = await run([{ seq: 0, plain: second(0, { video: MARK }) }], { expect: range(0, 4) });
    expect(verdict(pictureOnly)).toEqual(NOT_PROVEN);
    const broken = { seq: 1, plain: second(1, { video: BROKEN }) };
    expect(verdict(await run([marked(0), broken], { expect: range(0, 4) }))).toEqual(NOT_PROVEN);
  });

  test('ends with 1 when nothing at all is found', async () => {
    expect(verdict(await run(one, { expect: range(0, 4) }))).toEqual(['CLEAN', 1]);
    expect(verdict(await run(one, { expect: range(0, 4), forbid: [ana.name] }))).toEqual(NOT_PROVEN);
  });

  test('proves nothing without any sound or picture, or with a silent track', async () => {
    const empty = await run([{ seq: 0, plain: plainLog(state({ tracks: [] })) }]);
    expect(empty.report).toContain('no picture and no sound');
    const silent = await run([{ seq: 0, plain: plainLog(state(), frame(1, 0, US, sound())) }]);
    expect(silent.report).toContain('track 2 is empty');
  });
});
