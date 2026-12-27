import { describe, expect, it } from 'bun:test';
import { buildOutline, foldableItems, outlineProgress, outlineRows, startsFolded, type OutlineSource } from '../tree';

const item = (id: string, parentId: string | null = null, extra: Partial<OutlineSource> = {}): OutlineSource => ({
  id,
  parentId,
  isEpic: false,
  done: false,
  ...extra,
});
const epic = (id: string, extra: Partial<OutlineSource> = {}) => item(id, null, { isEpic: true, ...extra });
const open = () => false;
const shape = (rows: ReturnType<typeof outlineRows<OutlineSource>>) => rows.map((row) => `${'-'.repeat(row.level)}${row.item.id}`);

describe('work outline tree', () => {
  it('nests items under epics, epics first, and keeps the given order', () => {
    const rows = outlineRows(buildOutline([item('loose'), item('b', 'epic'), item('child', 'b'), epic('epic'), item('a', 'epic')]), open);
    expect(shape(rows)).toEqual(['epic', '-b', '--child', '-a', 'loose']);
    expect(rows.map((row) => [row.position, row.siblings])).toEqual([[1, 2], [1, 2], [1, 1], [2, 2], [2, 2]]);
  });

  it('says for each level above whether that branch goes on', () => {
    const rows = outlineRows(buildOutline([epic('epic'), item('a', 'epic'), item('a1', 'a'), item('b', 'epic'), item('b1', 'b')]), open);
    const guides = Object.fromEntries(rows.map((row) => [row.item.id, row.guides]));
    // The top level draws no line of its own, so only what follows the first entry matters to a row.
    expect(guides.a1).toEqual([false, true]);
    expect(guides.b1).toEqual([false, false]);
  });

  it('shows the parents of a match even when the filter left them out', () => {
    const pool = [epic('epic'), item('a', 'epic'), item('a1', 'a'), item('b', 'epic')];
    const rows = outlineRows(buildOutline([pool[2]!], pool), open);
    expect(rows.map((row) => [row.item.id, row.context])).toEqual([['epic', true], ['a', true], ['a1', false]]);
  });

  it('follows the order of the matches and puts a context parent where its first match is', () => {
    const pool = [epic('one'), item('a', 'one'), epic('two'), item('b', 'two'), item('c', 'two')];
    const rows = outlineRows(buildOutline([pool[4]!, pool[1]!, pool[3]!], pool), open);
    expect(shape(rows)).toEqual(['two', '-c', '-b', 'one', '-a']);
  });

  it('never loses a row to an unknown parent or a loop', () => {
    const rows = outlineRows(buildOutline([item('orphan', 'gone'), item('x', 'y'), item('y', 'x'), item('self', 'self')]), open);
    expect(rows.map((row) => row.item.id).sort()).toEqual(['orphan', 'self', 'x', 'y']);
  });

  it('starts with finished epics closed and leaves out what a closed row holds', () => {
    const nodes = buildOutline([epic('done', { done: true }), item('a', 'done'), epic('live'), item('b', 'live')]);
    expect(shape(outlineRows(nodes, startsFolded))).toEqual(['done', 'live', '-b']);
    expect(foldableItems(nodes).map((row) => row.id)).toEqual(['done', 'live']);
  });

  it('counts deliverables, not epics or child work, and requires no open child to count as done', () => {
    const items = [epic('epic'), item('a', 'epic', { done: true }), item('a1', 'a', { done: true }), item('b')];
    expect(outlineProgress(items)).toEqual({ done: 1, total: 2 });

    // A done deliverable with an open active child does not count as done.
    const withOpenChild = [
      epic('epic'),
      item('a', 'epic', { done: true }),
      item('a1', 'a', { done: false }),
      item('b', 'epic', { done: true }),
      item('b1', 'b', { done: false, active: false }),
    ];
    expect(outlineProgress(withOpenChild)).toEqual({ done: 1, total: 2 });
  });
});
