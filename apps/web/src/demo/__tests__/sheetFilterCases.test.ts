// The demo's rule for the filter of a sheet, on the value cases it shares with the server.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { baseDoc, judged, sheetOf } from './sheetRulesSupport';

interface ValueCase {
  name: string;
  filter: unknown;
  valid: boolean;
}

const SHARED = join(import.meta.dir, '../../../../../crates/achilles-sheet-codec/tests/fixtures/filter-cases.json');
const cases = (JSON.parse(readFileSync(SHARED, 'utf8')) as { values: ValueCase[] }).values;

test('the demo takes and refuses the shared filter values as the server does', () => {
  const base = baseDoc();
  expect(cases.length).toBeGreaterThan(100);
  for (const { name, filter, valid } of cases) {
    expect([name, judged(base, (doc) => void sheetOf(doc).set('filter', filter))]).toEqual([name, valid]);
  }
});
