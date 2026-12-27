import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { parseLog } from '../mlog';
import { ANA, BEN, US, ana, ben, cam, event, frame, json, mic, picture, plainLog, record, report, sound, state, stateOf } from './writer';

function rule(...records: Uint8Array[]): number {
  return ruleOf(plainLog(...records));
}

function ruleOf(plain: Uint8Array): number {
  try {
    parseLog(plain);
  } catch (error) {
    return (error as { rule: number }).rule;
  }
  return 0;
}

/** A trailer that fits, whatever the body holds. */
const signed = (body: Buffer): Buffer => Buffer.concat([body, createHash('sha256').update(body).digest()]);

const all = [
  state(),
  frame(1, 0, US + 20_000, sound()),
  frame(2, 1, US + 40_000, picture(true)),
  frame(2, 2, US + 60_000, picture(false)),
  report(1, US + 70_000),
  event(US + 80_000, 'mute', { n: 2 }),
  event(US + 81_000, 'unmute', { n: 2 }),
  event(US + 82_000, 'speakers', { speakers: [ANA] }),
  event(US + 83_000, 'join', ben),
  event(US + 84_000, 'track', mic(3, BEN)),
  event(US + 85_000, 'untrack', { n: 3 }),
  event(US + 86_000, 'leave', { id: BEN }),
  event(US + 87_000, 'disconnected'),
  event(US + 88_000, 'connected'),
];

describe('a plain log', () => {
  test('every record type is read', () => {
    const log = parseLog(plainLog(...all));
    expect(log.frames.map((f) => f.track)).toEqual([1, 2, 2]);
    expect(log.frames[2]!.lostBefore).toBe(true);
    expect([log.firstUs, log.lastUs, log.errUs]).toEqual([US, US + 88_000, 400]);
    expect(log.texts.length).toBe(10);
  });

  test('rule 4: too short, no magic or a trailer that does not fit', () => {
    expect(ruleOf(new Uint8Array(39))).toBe(4);
    expect(ruleOf(signed(Buffer.from('ACHLOG02'.padEnd(20, ' '))))).toBe(4);
    const changed = plainLog(...all);
    changed[20]! ^= 1;
    expect(ruleOf(changed)).toBe(4);
  });

  test('rule 5: a length of 0, a record too long or a byte left over', () => {
    expect(rule(state(), Buffer.from([0, 0, 0, 0, 3]))).toBe(5);
    expect(rule(state(), Buffer.from([200, 0, 0, 0, 3, 1]))).toBe(5);
    expect(rule(state(), Buffer.from([0]))).toBe(5);
  });

  test('rule 6: an unknown record type', () => {
    expect(rule(state(), record(5, Buffer.from('x')))).toBe(6);
    expect(rule(state(), record(0, Buffer.from('x')))).toBe(6);
  });

  test('rule 7: no state record first, or a second one', () => {
    expect(rule()).toBe(7);
    expect(rule(event(US, 'connected'), state())).toBe(7);
    expect(rule(state(), state())).toBe(7);
  });

  test('rule 8: JSON that is not exactly one of the known forms', () => {
    const bad = (value: unknown) => rule(record(1, json(value)));
    const full = JSON.stringify(stateOf());
    expect(bad('{')).toBe(8);
    expect(rule(record(1, Buffer.from([0x22, 0xff, 0x22])))).toBe(8);
    expect(bad(`\ufeff${full}`)).toBe(8);
    expect(bad(full.replace('"connected":true', '"connected":true,"connected":false'))).toBe(8);
    expect(bad(full.replace('"name":"Ana Putri"', '"name":"x","n\\u0061me":"Ana Putri"'))).toBe(8);
    expect(bad(stateOf({ extra: 1 }))).toBe(8);
    expect(bad(stateOf({ speakers: undefined }))).toBe(8);
    expect(bad(stateOf({ us: `${US}` }))).toBe(8);
    expect(bad(stateOf({ tracks: [{ ...mic(1, ANA), kind: 'video' }] }))).toBe(8);
    expect(bad(stateOf({ tracks: [mic(0, ANA)] }))).toBe(8);
    expect(rule(record(1, json(`${full}${' '.repeat(1024 * 1024)}`)))).toBe(8);
    expect(rule(state(), event(US, 'chat'))).toBe(8);
    expect(rule(state(), event(US, 'constructor'))).toBe(8);
    expect(rule(state(), event(US, 'mute', { n: 1, person: ANA }))).toBe(8);
    expect(rule(state(), event(US, 'track', { ...cam(3, ANA), source: 'window' }))).toBe(8);
  });

  test('rule 9: a frame or report of the wrong form', () => {
    const bad = (bytes: Uint8Array) => rule(state(), bytes);
    expect(bad(frame(1, 0, US, Buffer.alloc(0)))).toBe(9);
    expect(bad(frame(1, 0, US, Buffer.alloc(1501, 0x78)))).toBe(9);
    expect(bad(frame(2, 0, US, Buffer.alloc(4 * 1024 * 1024 + 1, 0x11)))).toBe(9);
    expect(bad(frame(1, 4, US, sound()))).toBe(9);
    expect(bad(frame(1, 1, US, sound()))).toBe(9);
    expect(bad(frame(2, 0, US, picture(true)))).toBe(9);
    expect(bad(frame(2, 1, US, picture(false)))).toBe(9);
    expect(bad(frame(2, 1, US, Buffer.from([0x10, 0, 0, 0x9d, 0x01, 0x2b, 0, 0, 0, 0])))).toBe(9);
    expect(bad(record(4, Buffer.alloc(23)))).toBe(9);
  });

  test('rule 10: a track number that is not live', () => {
    expect(rule(state(), frame(9, 0, US, sound()))).toBe(10);
    expect(rule(state(), report(9, US))).toBe(10);
    expect(rule(state(), event(US, 'untrack', { n: 9 }))).toBe(10);
    expect(rule(state(), event(US, 'untrack', { n: 1 }), frame(1, 0, US, sound()))).toBe(10);
    expect(rule(state(), event(US, 'mute', { n: 9 }))).toBe(10);
  });

  test('rule 11: people and tracks that do not add up', () => {
    const bad = (bytes: Uint8Array) => rule(state(), bytes);
    // Number 1 is live, though this person has no live track of this source.
    expect(bad(event(US, 'track', { ...cam(1, ANA), source: 'screen_share' }))).toBe(11);
    expect(bad(event(US, 'track', mic(3, BEN)))).toBe(11);
    expect(bad(event(US, 'track', mic(3, ANA)))).toBe(11);
    expect(bad(event(US, 'join', ana))).toBe(11);
    expect(bad(event(US, 'leave', { id: BEN }))).toBe(11);
    expect(bad(event(US, 'leave', { id: ANA }))).toBe(11);
    expect(bad(event(US, 'speakers', { speakers: [BEN] }))).toBe(11);
    expect(rule(state({ speakers: [BEN] }))).toBe(11);
    expect(rule(state({ people: [ana, ana] }))).toBe(11);
    expect(rule(state({ people: [ben], tracks: [mic(1, ANA)] }))).toBe(11);
  });

  test('rule 11: a leave takes the person out of the speakers', () => {
    const before = [state(), event(US + 1, 'join', ben), event(US + 2, 'speakers', { speakers: [ANA, BEN] }), event(US + 3, 'leave', { id: BEN })];
    expect(rule(...before, event(US + 4, 'mute', { n: 1 }))).toBe(0);
    expect(rule(...before, event(US + 4, 'speakers', { speakers: [ANA] }))).toBe(0);
    expect(rule(...before, event(US + 4, 'speakers', { speakers: [ANA, BEN] }))).toBe(11);
  });

  test('rule 12: a clock error from 0 to one second', () => {
    const claimed = (errUs: unknown) => rule(state({ clock: { offsetUs: 0, errUs } }));
    expect([-1, 0, 1_000_000, 1_000_001, 3_600_000_000].map(claimed)).toEqual([12, 0, 0, 12, 12]);
    expect(claimed(0.5)).toBe(8);
  });

  test('rule 12: a time before 2026 or more than 5 hours from the state record', () => {
    const late = US + 5 * 3600 * 1_000_000 + 1;
    expect(rule(state({ us: 1_767_225_599_999_999 }))).toBe(12);
    expect(rule(state(), event(late, 'connected'))).toBe(12);
    expect(rule(state(), frame(1, 0, late, sound()))).toBe(12);
    expect(rule(state(), report(1, 0))).toBe(12);
    expect(rule(state(), frame(1, 0, late - 1, sound()))).toBe(0);
  });
});
