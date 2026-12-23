import { expect, test } from 'bun:test';
import { LINE_NAMES, SHAPE_NAMES } from '../shapes';

test('every shape of the standard that is no line, and the line names', () => {
  expect(SHAPE_NAMES.size).toBe(177);
  expect(LINE_NAMES.size).toBe(9);
  for (const name of LINE_NAMES) expect(SHAPE_NAMES.has(name)).toBe(false);
  expect(['rect', 'flowChartOffpageConnector', 'chartPlus', 'lineInv'].every((name) => SHAPE_NAMES.has(name))).toBe(true);
});
