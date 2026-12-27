import { describe, expect, test } from 'bun:test';
import { joinToken } from '../../stack/token.ts';
import { calmToken } from '../calmToken.ts';
import { buildConfig } from '../plan.ts';

const keys = { key: 'rig', secret: 'made-up' };
const given = { recipeName: 'x', serverMemory: '1g', hours: 8, seed: 1, startedAt: 0 };
const NOW = 1_700_000_000_000;

const lasts = (token: string) => {
  const claims = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { exp: number };
  return claims.exp - NOW / 1000;
};

describe('the token of the calm room', () => {
  test('lasts 10 minutes in a rehearsal and an hour in a long run, and the settings keep it', () => {
    const rehearsal = buildConfig({ ...given, minutes: 20 });
    const long = buildConfig(given);
    expect([rehearsal.calmTokenSeconds, long.calmTokenSeconds]).toEqual([600, 3600]);
    expect(lasts(calmToken(keys, 'cleo', rehearsal, NOW))).toBe(600);
    expect(lasts(calmToken(keys, 'cleo', long, NOW))).toBe(3600);
  });

  test('every other token still lasts an hour', () => {
    expect(lasts(joinToken(keys, 'ana', { room: 'calm' }, NOW))).toBe(3600);
  });
});
