import { describe, expect, test } from 'bun:test';
import { DEFAULT_LAYOUT, placeWidgets, TEMPLATES, tidyLayout, type PlacedWidget } from '../homeLayout';
import { resolveLayout, spotsToSave } from '../homePlacement';

const H = { files: 50, inbox: 100, upnext: 40, due: 30, composer: 20, minical: 40, agents: 30 };
const at = (boxes: ReturnType<typeof resolveLayout>, id: string) => {
  const b = boxes.find((x) => x.id === id)!;
  return [b.x, b.y];
};

describe('home placement', () => {
  test('a template without positions packs top-left, short widgets stacking beside a tall one', () => {
    const boxes = resolveLayout(TEMPLATES.overview.widgets, H, false);
    expect(at(boxes, 'files')).toEqual([0, 0]);
    expect(at(boxes, 'inbox')).toEqual([0, 50]);
    expect(at(boxes, 'upnext')).toEqual([8, 50]);
    expect(at(boxes, 'due')).toEqual([8, 90]);
    expect(at(boxes, 'composer')).toEqual([0, 150]);
  });

  test('a placed widget keeps its spot and leaves the gap empty', () => {
    const list: PlacedWidget[] = [
      { id: 'composer', size: 'l', x: 2, y: 0 },
      { id: 'upnext', size: 's', x: 0, y: 40 },
    ];
    const boxes = resolveLayout(list, H, false);
    expect(at(boxes, 'composer')).toEqual([2, 0]);
    expect(at(boxes, 'upnext')).toEqual([0, 40]);
  });

  test('a widget in the way is pushed down, never overlapped', () => {
    const list: PlacedWidget[] = [
      { id: 'upnext', size: 's', x: 0, y: 0 },
      { id: 'due', size: 's', x: 2, y: 10 },
    ];
    const boxes = resolveLayout(list, H, false);
    expect(at(boxes, 'due')).toEqual([2, 40]);
  });

  test('a moved widget stays where it is put; one it covers swaps up when there is room, else moves down', () => {
    const list: PlacedWidget[] = [
      { id: 'upnext', size: 's', x: 0, y: 0 },
      { id: 'due', size: 's', x: 0, y: 60 },
    ];
    const up = resolveLayout(list, H, false, { id: 'due', x: 0, y: 10 });
    expect(at(up, 'due')).toEqual([0, 10]);
    expect(at(up, 'upnext')).toEqual([0, 40]);
    // Covering the lower part of a widget that has room above moves it up instead of down.
    const swap = resolveLayout([{ id: 'upnext', size: 's', x: 0, y: 40 }, { id: 'due', size: 's', x: 0, y: 100 }], H, false, { id: 'due', x: 0, y: 60 });
    expect(at(swap, 'due')).toEqual([0, 60]);
    expect(at(swap, 'upnext')).toEqual([0, 20]);
    // Dragging past a widget lets it slip up into the space the dragged one left.
    const past = resolveLayout(list, H, false, { id: 'upnext', x: 0, y: 75 });
    expect(at(past, 'upnext')).toEqual([0, 75]);
    expect(at(past, 'due')).toEqual([0, 45]);
    // With no room above, a covered widget moves down below the dragged one.
    const down = resolveLayout(list, H, false, { id: 'upnext', x: 0, y: 50 });
    expect(at(down, 'due')).toEqual([0, 90]);
  });

  test('focus leaves the scene open above the composer and lines its three widgets up below it', () => {
    const boxes = resolveLayout(TEMPLATES.focus.widgets, { ...H, approvals: 30 }, false);
    expect(at(boxes, 'composer')).toEqual([0, 32]);
    expect(at(boxes, 'approvals')).toEqual([0, 52]);
    expect(at(boxes, 'upnext')).toEqual([4, 52]);
    expect(at(boxes, 'due')).toEqual([8, 52]);
  });

  test('a widget just added goes below everything, not into a gap', () => {
    const list: PlacedWidget[] = [{ id: 'composer', size: 'l', x: 4, y: 0 }, { id: 'minical', size: 's' }];
    expect(at(resolveLayout(list, H, false), 'minical')).toEqual([0, 20]);
  });

  test('columns are clamped so a widget never leaves the grid, also when Home is narrow', () => {
    const list: PlacedWidget[] = [{ id: 'due', size: 's', x: 10, y: 0 }];
    expect(at(resolveLayout(list, H, false), 'due')).toEqual([8, 0]);
    expect(at(resolveLayout(list, H, true), 'due')).toEqual([6, 0]);
  });

  test('on a phone every widget takes the full row, one under the other', () => {
    const list: PlacedWidget[] = [
      { id: 'upnext', size: 's' },
      { id: 'due', size: 's' },
    ];
    const boxes = resolveLayout(list, H, 'phone');
    expect(boxes.map((b) => [b.x, b.w])).toEqual([
      [0, 12],
      [0, 12],
    ]);
    expect(at(boxes, 'due')[1]).toBeGreaterThanOrEqual(H.upnext);
  });

  test('tidy up keeps the reading order and drops the positions', () => {
    const list: PlacedWidget[] = [
      { id: 'due', size: 's', x: 0, y: 80 },
      { id: 'composer', size: 'l', x: 4, y: 0 },
    ];
    expect(tidyLayout(list)).toEqual([
      { id: 'composer', size: 'l' },
      { id: 'due', size: 's' },
    ]);
  });

  test('a move on a narrow Home stores only the moved widget, so the desktop arrangement survives', () => {
    const wide = resolveLayout(DEFAULT_LAYOUT, H, false);
    // A side panel narrows Home; the composer is nudged down one step.
    const pinnedNarrow = placeWidgets(DEFAULT_LAYOUT, new Map(resolveLayout(DEFAULT_LAYOUT, H, true).map((b) => [b.id, { x: b.x, y: b.y }])));
    const drawn = resolveLayout(pinnedNarrow, H, true, { id: 'composer', x: 0, y: at(wide, 'composer')[1] + 10 });
    const saved = placeWidgets(DEFAULT_LAYOUT, spotsToSave(DEFAULT_LAYOUT, drawn, 'composer', H, true));
    // Back on a wide screen every other widget is where it was.
    const after = resolveLayout(saved, H, false);
    for (const id of ['files', 'inbox', 'upnext', 'due']) expect(at(after, id)).toEqual(at(wide, id));
    expect(at(after, 'composer')).toEqual([0, at(wide, 'composer')[1] + 10]);
  });

  test('a narrow column is clamped back into 12 columns for the moved widget', () => {
    const list: PlacedWidget[] = [{ id: 'composer', size: 'l', x: 0, y: 0 }];
    const drawn = resolveLayout(list, H, true, { id: 'composer', x: 6, y: 0 });
    expect(spotsToSave(list, drawn, 'composer', H, true).get('composer')).toEqual({ x: 0, y: 0 });
  });

  test('a move on a wide Home stores every drawn spot', () => {
    const drawn = resolveLayout(DEFAULT_LAYOUT, H, false);
    expect(spotsToSave(DEFAULT_LAYOUT, drawn, 'due', H, false).size).toBe(drawn.length);
  });
});
