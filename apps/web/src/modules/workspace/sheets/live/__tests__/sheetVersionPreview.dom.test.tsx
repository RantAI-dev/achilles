// How one version of a sheet is drawn read-only: the grid of the editor over the bytes alone.
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as Y from 'yjs';
import { createSheetText } from '../../calc/sheetText';
import { recorder } from '../../grid/__tests__/paintScene';
import { SHEET_SEED } from '../../model/seed';
import { createSheetModel } from '../../model/sheetModel';
import type { SheetModel } from '../../model/types';
import { testCalc } from '../../screen/__tests__/support/calcPort';
import { at, useGridSize } from '../../screen/__tests__/support/mount';
import { ShownText } from '../../screen/__tests__/support/shownText';
import { StandInText } from '../../screen/__tests__/support/standInText';
import SheetVersionPreview from '../SheetVersionPreview';

useGridSize(beforeAll, afterAll);

const CANNOT = "This version can't be shown here. You can still restore it.";

/** The bytes of a version that holds what `fill` writes. */
function version(fill?: (model: SheetModel, doc: Y.Doc) => void): Uint8Array {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, SHEET_SEED);
  const model = createSheetModel(doc, { editable: () => true });
  fill?.(model, doc);
  model.destroy();
  return Y.encodeStateAsUpdate(doc);
}

/** A budget with a style, a merge, a formula, a second sheet and a hidden one. */
function budget(model: SheetModel): void {
  const { actions } = model;
  const first = model.raw.order[0];
  const view = model.view(first);
  const b1 = `${view.rowAt(1)},${view.colAt(2)}`;
  actions.setCells(first, [
    [1, 1, 'Item'],
    [1, 2, 100],
    [2, 2, `=\`${b1}\`*2`],
    [3, 1, 'Total'],
  ]);
  actions.setStyle(first, { top: 1, left: 2, bottom: 1, right: 2 }, { fill: '#FFEE00', bold: true });
  actions.merge(first, { top: 3, left: 1, bottom: 3, right: 2 });
  actions.resizeCols(first, 1, 1, 200);
  actions.addSheet('Costs');
  actions.setCells(model.raw.order[1], [[1, 1, 'Rent']]);
  actions.addSheet('Secret');
  actions.setSheetState(model.raw.order[2], 'hidden');
}

const sheetsOf = (state: Uint8Array): string[] => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const model = createSheetModel(doc, { editable: () => false });
  const order = [...model.raw.order];
  model.destroy();
  return order;
};

function show(state: Uint8Array, extra: Partial<React.ComponentProps<typeof SheetVersionPreview>> = {}) {
  const calc = testCalc();
  const drawn = recorder();
  let ended = 0;
  const startCalc = () => {
    const port = calc.start();
    return { ...port, terminate: () => ((ended += 1), port.terminate()) };
  };
  const createText = () => new StandInText();
  const element = (of: Uint8Array) => (
    <SheetVersionPreview state={of} startCalc={startCalc} createText={createText} surface={{ context: () => drawn }} {...extra} />
  );
  const view = render(element(state));
  return { ...view, element, drawn, started: () => calc.started(), ended: () => ended };
}

const tabs = () => screen.queryAllByRole('tab').map((tab) => tab.textContent);
const selected = () => screen.queryAllByRole('tab').find((tab) => tab.getAttribute('aria-selected') === 'true')?.textContent;
const gridCell = (row: number, col: number) =>
  document.querySelector(`[role="grid"] [role="row"][aria-rowindex="${row + 1}"] [role="gridcell"][aria-colindex="${col + 1}"]`);
const textOf = (row: number, col: number) => gridCell(row, col)?.textContent ?? '';
const held = () => screen.getByRole('group', { name: 'Selected cell' }).textContent;
const input = () => document.querySelector<HTMLTextAreaElement>('[data-grid-scroller] textarea')!;

function click(x: number, row: number): void {
  const surface = input().parentElement as HTMLElement;
  const press = { clientX: x, clientY: at(row, 1).clientY, button: 0, pointerId: 1, pointerType: 'mouse' };
  fireEvent.pointerDown(surface, press);
  fireEvent.pointerUp(surface, press);
}

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 120)));

describe('the preview of a version of a sheet', () => {
  it('draws the cells with their styles, merges, sizes and calculated values', async () => {
    const view = show(version(budget));
    await waitFor(() => expect(textOf(2, 2)).toBe('200'));
    expect(textOf(1, 1)).toBe('Item');
    expect(gridCell(3, 1)!.getAttribute('aria-colspan')).toBe('2');
    await waitFor(() => {
      expect(view.drawn.calls.some((call) => call.name === 'fillRect' && call.fillStyle === '#FFEE00')).toBe(true);
    });
    expect(view.drawn.calls.some((call) => call.name === 'fillText' && call.args[0] === '100' && call.font.includes('bold'))).toBe(true);
  }, 20000);

  it('does not show the content of a version whose sheets are all hidden', () => {
    show(version((model, doc) => {
      model.actions.setCells(model.raw.order[0], [[1, 1, 'Secret']]);
      doc.getMap<Y.Map<unknown>>('sheets').get(model.raw.order[0])!.set('state', 'hidden');
    }));
    expect(screen.getByRole('alert').textContent).toBe(CANNOT);
    expect(document.body.textContent).not.toContain('Secret');
  });

  it('lists the sheets that show, opens them, and leaves a hidden one out', async () => {
    show(version(budget));
    await waitFor(() => expect(tabs()).toEqual(['Sheet1', 'Costs']));
    expect(selected()).toBe('Sheet1');
    fireEvent.click(screen.getByRole('tab', { name: 'Costs' }));
    expect(selected()).toBe('Costs');
    expect(textOf(1, 1)).toBe('Rent');
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Costs' }), { key: 'ArrowRight' });
    expect(selected()).toBe('Sheet1');
  }, 20000);

  it('opens on the sheet open in the editor, when the version has it', async () => {
    const state = version(budget);
    const [, costs, secret] = sheetsOf(state);
    const first = show(state, { openSheet: costs });
    await waitFor(() => expect(selected()).toBe('Costs'));
    first.unmount();
    for (const openSheet of ['gone1234', secret]) {
      const view = show(state, { openSheet });
      await waitFor(() => expect(selected()).toBe('Sheet1'));
      view.unmount();
    }
  }, 20000);

  it('shows the sheet names as the editor shows them', async () => {
    const twice = version((model, doc) => {
      model.actions.addSheet('Costs');
      doc.getMap<Y.Map<unknown>>('sheets').get(model.raw.order[1])!.set('name', 'Sheet1');
    });
    show(twice, { createText: () => new ShownText() });
    await waitFor(() => expect(tabs()).toEqual(['Sheet1', 'Sheet1 (2)']));
  }, 20000);

  it('says what a selected cell holds, a formula with addresses', async () => {
    show(version(budget));
    await waitFor(() => expect(held()).toContain('Item'));
    expect(held()).toContain('A1');
    // Column A is 200 wide here, so what is column B by default is still in column A.
    click(48 + 150, 1);
    expect(held()).toContain('A1');
    click(48 + 250, 1);
    expect(held()).toContain('B1');
    expect(held()).toContain('100');
    click(48 + 250, 2);
    expect(held()).toContain('B2');
    expect(held()).toContain('=B1*2');
  }, 20000);

  it('takes addresses and names from the product text functions', async () => {
    const state = version((model, doc) => {
      budget(model);
      doc.getMap<Y.Map<unknown>>('sheets').get(model.raw.order[1])!.set('name', 'Sheet1');
    });
    show(state, { createText: () => createSheetText() });
    await waitFor(() => expect(tabs()).toEqual(['Sheet1', 'Sheet1 (2)']));
    click(48 + 250, 2);
    await waitFor(() => expect(held()).toContain('=B1*2'));
  }, 20000);

  it('says so when a formula cannot be shown', async () => {
    show(version(budget), { createText: () => new StandInText('failed') });
    await waitFor(() => expect(tabs().length).toBe(2));
    click(48 + 250, 2);
    expect(held()).toContain('Formulas cannot be shown now');
    expect(held()).not.toContain('r1');
  }, 20000);

  it('is for reading only', async () => {
    const state = version(budget);
    const copy = state.slice();
    show(state);
    await waitFor(() => expect(textOf(1, 1)).toBe('Item'));
    expect(input().readOnly).toBe(true);
    fireEvent.input(input(), { target: { value: 'typed over' } });
    fireEvent.keyDown(input(), { key: 'Delete' });
    fireEvent.doubleClick(input().parentElement!, at(1, 1));
    await settle();
    expect(textOf(1, 1)).toBe('Item');
    expect(state).toEqual(copy);
  }, 20000);

  it.each([
    ['bytes that are no update', () => new Uint8Array([9, 9, 9, 9, 9])],
    ['an update with a part missing', () => {
      const doc = new Y.Doc();
      doc.getArray('order').push(['a']);
      const before = Y.encodeStateVector(doc);
      doc.getArray('order').push(['b']);
      return Y.encodeStateAsUpdate(doc, before);
    }],
    ['the state of a document', () => {
      const doc = new Y.Doc();
      doc.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
      return Y.encodeStateAsUpdate(doc);
    }],
  ] as const)('says it cannot show %s', async (_what, bytes) => {
    const view = show(bytes());
    expect((await screen.findByRole('alert')).textContent).toBe(CANNOT);
    expect(screen.queryByRole('grid') === null).toBe(true);
    view.unmount();
    expect(view.ended()).toBe(view.started());
  }, 20000);

  it('shows an empty sheet for an empty version', async () => {
    show(new Uint8Array([0, 0]));
    await waitFor(() => expect(tabs()).toEqual(['Sheet1']));
    expect(textOf(1, 1)).toBe('');
    expect(screen.queryByRole('alert') === null).toBe(true);
  }, 20000);

  it('ends its calculation when it goes away, and when another version takes its place', async () => {
    const view = show(version(budget));
    await waitFor(() => expect(textOf(2, 2)).toBe('200'));
    expect([view.started(), view.ended()]).toEqual([1, 0]);
    view.rerender(view.element(version((model) => model.actions.setCells(model.raw.order[0], [[1, 1, 'Later']]))));
    await waitFor(() => expect(textOf(1, 1)).toBe('Later'));
    expect(view.ended()).toBe(1);
    view.unmount();
  }, 20000);
});
