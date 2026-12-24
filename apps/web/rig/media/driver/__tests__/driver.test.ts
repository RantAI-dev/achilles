import { describe, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redact } from '../redact.ts';
import { silenceWatch } from '../silence.ts';
import { lineTail } from '../tail.ts';

describe('silence', () => {
  test('of 5 s names the page, and a word from it starts the time again', () => {
    const watch = silenceWatch();
    watch.heard('ana', 0);
    watch.heard('ben', 3000);
    expect(watch.silent(5000)).toBe(undefined);
    expect(watch.silent(5001)).toBe('ana');
    watch.heard('ana', 5001);
    expect(watch.silent(8001)).toBe('ben');
  });

  test('is allowed for 15 s while a page loads again', () => {
    const watch = silenceWatch();
    watch.heard('ana', 0);
    watch.reloading('ana', 1000);
    expect(watch.silent(16_000)).toBe(undefined);
    expect(watch.silent(16_001)).toBe('ana');
  });
});

test('a followed file gives whole lines once, also when a letter is cut in half', () => {
  const folder = mkdtempSync(join(tmpdir(), 'tail-test-'));
  const file = join(folder, 'lines');
  const next = lineTail(file);
  expect(next()).toEqual([]);
  const bytes = Buffer.from('one\ntwö\n');
  appendFileSync(file, bytes.subarray(0, 7));
  expect(next()).toEqual(['one']);
  appendFileSync(file, bytes.subarray(7));
  expect(next()).toEqual(['twö']);
  expect(next()).toEqual([]);
  rmSync(folder, { recursive: true });
});

test('tokens and secrets are cut from a log, the rest stays', () => {
  const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbmEifQ.c2lnbmF0dXJl';
  expect(redact(`GET /rtc?access_token=${token}&v=2 key=hush`, ['hush'])).toBe('GET /rtc?access_token=<token>&v=2 key=<secret>');
  expect(redact('eyJust.words')).toBe('eyJust.words');
});
