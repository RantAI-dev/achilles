import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { parseRange, USAGE } from '../inputs';
import type { Outcome } from '../report';
import { BROKEN, cita, CITA, CUT, MARK, run, second, STOPPED } from './bucket';
import { ana, ANA, cam, event, frame, mic, objectName, pathOf, picture, plainLog, record, seal, sound, state, US } from './writer';

const one = [{ seq: 0, plain: second(0) }];
const verdict = (o: Outcome): [string, number] => [o.verdict, o.exit];
const hits = (o: Outcome, what: string): number => o.report.split('\n').filter((l) => l.startsWith(`  ${what}  `)).length;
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

  test('every report and the usage text name what is not covered, the verdict stays last', async () => {
    for (const got of [await run(one), await run([])]) {
      expect(got.report).toContain('a name drawn into a finished file is not seen');
      expect(got.report.trimEnd().split('\n').pop()).toBe(got.verdict);
    }
    expect(USAGE).toContain('a name drawn into a finished file is not seen');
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

  test('a name of 3 letters, as a word and not in media bytes', async () => {
    const forbid = [cita.name, 'Eva'];
    const inBytes = await run([{ seq: 0, plain: second(0, { extra: [frame(1, 0, US + 300_000, Buffer.from('\x78\0 Eva '))] }) }], { forbid });
    expect(verdict(inBytes)).toEqual(['CLEAN', 0]);
    expect(inBytes.report).toContain('not in media bytes: string 2 of the list');
    const joins = (name: string) => second(0, { extra: [event(US + 300_000, 'join', { ...cita, name })] });
    const field = await run([{ seq: 0, plain: joins('Eva Santoso') }], { forbid });
    expect(verdict(field)).toEqual(['FOUND', 1]);
    expect(field.report).toContain('string 2 as a word in the record');
    expect(verdict(await run([{ seq: 0, plain: joins('Evan Santoso') }], { forbid }))).toEqual(['CLEAN', 0]);
    const named = await run(one, { forbid, files: { 'finished/Eva.mp4': Buffer.from('\0\0\0\x18ftypisom') } });
    expect(named.report).toContain('string 2 as a word in the name');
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

  test('a finished file: its boxes are walked and its sound is timed by the packets', async () => {
    const got = await run(one, { files: { 'finished/timed.mp4': Buffer.from('\0\0\0\x08ftypxx') } });
    expect(got.report).toContain('timed.mp4  sound at 30.00 s');
    expect(got.report).toContain('timed.mp4  2 bytes after the last box');
    const webm = await run(one, { files: { 'finished/a.webm': Buffer.from('1a45dfa3800000', 'hex') } });
    expect(webm.report).toContain('a.webm  2 bytes after the segment or cut short');
  });

  test('a long list of problems says how much it leaves out', async () => {
    const files = Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`blobs/${i}`, Buffer.from('x')]));
    expect((await run(one, { files })).report).toContain('  and 5 more');
  });

  test('a track that is named and gave nothing', async () => {
    const got = await run([{ seq: 0, plain: plainLog(state({ tracks: [mic(1, ANA)] }), event(US + 1, 'untrack', { n: 1 })) }]);
    expect(verdict(got)).toEqual(NOT_PROVEN);
    expect(got.report).toContain('track 1 is empty');
  });

  test('a microphone that was muted all the time may give nothing', async () => {
    const muted = state({ tracks: [{ ...mic(1, ANA), muted: true }, cam(2, ANA)] });
    const key = frame(2, 1, US, picture(true));
    expect(verdict(await run([{ seq: 0, plain: plainLog(muted, key) }]))).toEqual(['CLEAN', 0]);
    const opened = await run([{ seq: 0, plain: plainLog(muted, key, event(US + 1, 'unmute', { n: 1 })) }]);
    expect(opened.report).toContain('track 1 is empty');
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

  test('fail it behind a marked loss too, with what the decoder said, and whatever is allowed', async () => {
    for (const allowLoss of [false, true]) {
      const got = await run([{ seq: 0, plain: second(0, { video: BROKEN, lost: true }) }], { allowLoss });
      expect(verdict(got)).toEqual(NOT_PROVEN);
      expect(got.report).toContain('does not decode');
      expect(got.report).toContain('000000.mlog  invalid data');
    }
  });

  const at = (ms: number) => US + ms * 1000;
  const log = (...records: Uint8Array[]) => [{ seq: 0, plain: plainLog(state(), frame(1, 0, at(0), sound()), frame(2, 1, at(0), picture(true)), ...records) }];
  const lost = frame(2, 2, at(100), picture(false, BROKEN));

  test('a keyframe with the loss mark or behind it', async () => {
    const marked = await run(log(frame(2, 3, at(100), picture(true, BROKEN))));
    const behind = await run(log(frame(2, 2, at(100), picture(false)), frame(2, 1, at(200), picture(true, BROKEN))));
    const later = await run(log(lost, frame(2, 1, at(200), picture(true, BROKEN))));
    for (const got of [marked, behind, later]) {
      expect(verdict(got)).toEqual(NOT_PROVEN);
      expect(got.report).toContain('a video frame at offset');
    }
  });

  test('a sound packet with the loss mark', async () => {
    for (const flags of [[2], [2, 0]]) {
      const got = await run(log(...flags.map((flag, i) => frame(1, flag, at(100 + i * 20), sound(BROKEN)))));
      expect(verdict(got)).toEqual(NOT_PROVEN);
      expect(got.report).toContain('a audio frame at offset');
    }
  });

  test('a stopped decoder and a track that gave nothing', async () => {
    const at = (ms: number) => US + ms * 1000;
    const log = (...records: Uint8Array[]) => [{ seq: 0, plain: plainLog(state(), frame(1, 0, at(0), sound()), ...records) }];
    const stopped = await run(log(frame(2, 1, at(0), picture(true)), frame(2, 2, at(100), picture(false, STOPPED))));
    expect(verdict(stopped)).toEqual(NOT_PROVEN);
    expect(stopped.report).toContain('stopped');
    const nothing = await run(log(frame(2, 3, at(0), picture(true, BROKEN))));
    expect(verdict(nothing)).toEqual(NOT_PROVEN);
    expect(nothing.report).toContain('nothing of a video track decodes');
  });

  test('a keyframe that decodes but is not whole, and a decoder that can not tell', async () => {
    const cut = await run(log(frame(2, 1, at(100), picture(true, CUT))));
    expect(verdict(cut)).toEqual(NOT_PROVEN);
    expect(cut.report).toContain('is not whole: cut short');
    const broke = await run(one, { decoder: { keyframes: async () => ({ refused: [], complete: false }) } });
    expect(verdict(broke)).toEqual(NOT_PROVEN);
    const blind = await run(one, { decoder: { lacks: async () => 'no such decoder' } });
    expect(verdict(blind)).toEqual(NOT_PROVEN);
    expect(blind.report).toContain('no such decoder');
  });

  test('a missing sequence number alone is no loss and no failure', async () => {
    expect(verdict(await run([...one, { seq: 2, plain: second(2) }]))).toEqual(['CLEAN', 0]);
    expect(verdict(await run([...one, { seq: 2, plain: second(2, { video: BROKEN }) }]))).toEqual(NOT_PROVEN);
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

  test('proves nothing with a forbidden string, and needs none', async () => {
    const objects = [marked(0), marked(4)];
    const demanded = (forbid: string[]) => run(objects, { expect: range(0, 5), forbid });
    expect(verdict(await demanded([]))).toEqual(['FOUND', 0]);
    const got = await demanded([ana.name]);
    expect(verdict(got)).toEqual(NOT_PROVEN);
    expect(got.report).toContain('magenta: in every 5 s');
    expect(USAGE).toContain('any string that is found makes it NOT PROVEN');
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
