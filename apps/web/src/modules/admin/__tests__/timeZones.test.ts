import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TIME_ZONES } from '../memberProfile';

// The server validates against this file; the admin list must stay identical to it.
const serverList = readFileSync(
  join(import.meta.dir, '../../../../../../crates/achilles-contacts/data/time-zones.txt'),
  'utf8'
)
  .split('\n')
  .map((line) => line.trim())
  .filter(Boolean);

describe('time zone list', () => {
  test('matches the server list exactly, in order', () => {
    expect(TIME_ZONES.length).toBeGreaterThan(300);
    expect([...TIME_ZONES]).toEqual(serverList);
  });
});
