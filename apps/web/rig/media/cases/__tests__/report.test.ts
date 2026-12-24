import { expect, test } from 'bun:test';
import { caseLine, failureText, suiteLine, type About } from '../report.ts';
import { lastEvents } from '../stage.ts';
import type { CaseResult } from '../types.ts';
import { picture, state } from './made.ts';

const about: About = {
  recipe: 'livekit-1.14.1', server: '1.14.1', browser: 'Chrome/154', client: '2.25.0', recipePath: 'r.json', kind: 'chrome', out: '/tmp/run',
};
const passed: CaseResult = { name: 'mute', result: 'pass', seconds: 12.34, load: 3.21, steps: [], notes: [] };
const failed: CaseResult = {
  ...passed, result: 'fail',
  failure: { step: 'the host mutes ana', check: 'ben is told', who: 'ben', withinMs: 2000, came: ['ben got no "trackMuted"'], afterMs: 3512, last: ['   0.10 s  connected'] },
};

test('a failure says everything somebody needs who was not there', () => {
  const text = failureText(about, failed);
  for (const part of ['mute', 'load 3.2', 'livekit-1.14.1 (1.14.1), Chrome/154, client 2.25.0', 'the host mutes ana', 'ben is told, 2.0 s',
    'ben got no "trackMuted"', '3.5 s after', '0.10 s  connected', '--recipe r.json --browser chrome --case mute', '/tmp/run']) {
    expect(text).toContain(part);
  }
  expect(failureText(about, passed)).toBe('');
});

test('the command to run it again breaks it again', () => {
  expect(failureText(about, { ...failed, broken: 'no news' })).toContain('--case mute --break');
});

test('a case from another file is run again from there', () => {
  expect(failureText({ ...about, from: 'x.ts' }, failed)).toContain('--case mute --from x.ts');
});

test('a note stands behind the case', () => {
  expect(caseLine({ ...passed, notes: ['nobody noticed'] })).toContain('load 3.2  nobody noticed');
});

test('no token is printed', () => {
  const token = 'eyJhbGciOi.eyJzdWIi.c2lnbmF0dXJl';
  const result = { ...failed, reason: token, failure: { ...failed.failure!, came: [token], last: [token] } };
  expect(`${failureText(about, result)}${caseLine(result)}${suiteLine([result], 1, token)}`.includes('eyJ')).toBe(false);
});

test('only a suite in which every case ran and passed is a pass', () => {
  expect(suiteLine([passed, passed], 2)).toBe('suite: PASS, 2 passed, 0 failed, 0 not tested');
  expect(suiteLine([passed, failed], 2)).toContain('suite: FAIL, 1 passed, 1 failed');
  expect(suiteLine([passed, { ...passed, result: 'not-tested' }], 2)).toContain('suite: FAIL, 1 passed, 0 failed, 1 not tested');
  expect(suiteLine([passed], 2)).toContain('suite: FAIL, 1 passed, 0 failed, 1 not tested');
  expect(suiteLine([passed], 1, 'the container server stopped')).toContain('suite: FAIL');
  expect(suiteLine([], 0)).toContain('suite: FAIL');
});

test('the last events of a person are the last ten, with the last picture they got', () => {
  const events = [...Array.from({ length: 12 }, (_, i) => state(i * 100, 'ben', `n${i}`)), state(500, 'ana', 'other'), picture(1500, 1)];
  const lines = lastEvents(events, 'ben', 1000);
  expect(lines).toHaveLength(11);
  expect(lines[0]!).toBe('  -0.80 s  n2');
  expect(lines[10]!).toBe('   0.50 s  last picture of ana camera, carries 1');
});
