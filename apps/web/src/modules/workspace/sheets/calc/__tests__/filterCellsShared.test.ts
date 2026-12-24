// The cases that fix what a filter condition matches, which achilles-sheets runs through the codec
// too. Read by path, so `web_paths` of scripts/check.sh has to name the file.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, test } from 'bun:test';
import type { FilterCondition } from '../../model/filterTypes';
import { createSheetText } from '../sheetText';

type Match = { name: string; text: string; number: number | null; condition: FilterCondition; expected: boolean };

const CASES = join(import.meta.dir, '../../../../../../../../crates/achilles-sheet-codec/tests/fixtures/filter-cases.json');
const { matches } = JSON.parse(readFileSync(CASES, 'utf8')) as { matches: Match[] };

const sheetText = createSheetText();
beforeAll(async () => {
  if (sheetText.getSnapshot() === 'loading') await new Promise<void>((done) => sheetText.subscribe(done));
  expect(sheetText.getSnapshot()).toBe('ready');
});

describe('filterCells', () => {
  test.each(matches)('$name', ({ text, number, condition, expected }) => {
    expect(sheetText.filterCells(condition, [[text, number]])).toEqual([expected]);
  });
});
