// Undo of cells that an earlier undo brought back. Yjs 13.6.33 leaves a value behind without the
// patch in `apps/web/patches`.
import { expect, test } from 'bun:test';
import { open, seededDoc } from './helpers';

test('undo empties every cell that it brought back and that was written over since', () => {
  const { model } = open({}, seededDoc());
  const row = () => [1, 2, 3].map((col) => model.view('s1').cellAt(1, col));
  const { setCells } = model.actions;
  setCells('s1', [[1, 1, 'a'], [1, 2, 'b'], [1, 3, 'c']]);
  setCells('s1', [[1, 1, null], [1, 2, null], [1, 3, null]]);
  model.undo();
  expect(row()).toEqual(['a', 'b', 'c']);
  setCells('s1', [[1, 3, 'd']]);
  model.undo();
  expect(row()).toEqual(['a', 'b', 'c']);
  model.undo();
  expect(row()).toEqual([undefined, undefined, undefined]);
});
