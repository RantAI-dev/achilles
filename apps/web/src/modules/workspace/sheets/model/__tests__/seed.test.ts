import { describe, expect, test } from 'bun:test';
import cases from '@/lib/__tests__/fixtures/sheet-doc-cases.json';
import { SHEET_SEED } from '../seed';

// The codec's generator writes its `seed` case and the file the server takes from the same bytes.
// The case is compared here, because the web gate runs no test that reads a file of the crates.
const SEED_CASE = cases.cases.find((one) => one.name === 'seed');

describe('the seed', () => {
  test('is the first content the server takes, byte for byte', () => {
    expect(SEED_CASE?.updates).toEqual([Buffer.from(SHEET_SEED).toString('base64')]);
  });
});
