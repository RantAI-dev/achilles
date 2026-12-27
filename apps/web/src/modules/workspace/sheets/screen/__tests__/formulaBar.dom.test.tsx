import { act, fireEvent } from '@testing-library/react';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mount, room, useGridSize, type Mounted } from './support/mount';

useGridSize(beforeAll, afterAll);

const focusBar = (sheet: Mounted) => act(() => sheet.bar().focus());
const typeBar = (sheet: Mounted, value: string) => fireEvent.input(sheet.bar(), { target: { value } });
const barKey = (sheet: Mounted, key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(sheet.bar(), { key, ...init });

function go(sheet: Mounted, where: string) {
  act(() => sheet.nameBox().focus());
  fireEvent.change(sheet.nameBox(), { target: { value: where } });
  fireEvent.keyDown(sheet.nameBox(), { key: 'Enter' });
}

const filled = () =>
  room((model) => {
    model.actions.setCells('s1', [[1, 1, 'first'], [20, 2, 'far']]);
    const made = model.actions.addSheet('My sheet') as { sheet: string };
    model.actions.setCells(made.sheet, [[2, 2, 'other']]);
  });

describe('the formula bar', () => {
  it('names the active cell or area and shows its content', async () => {
    const sheet = await mount(filled());
    expect(sheet.nameBox().value).toBe('A1');
    expect(sheet.bar().value).toBe('first');
    sheet.click(2, 3, { shiftKey: true });
    expect(sheet.nameBox().value).toBe('A1:C2');
    expect(sheet.bar().value).toBe('first');
  });

  it('goes where the name says', async () => {
    const sheet = await mount(filled());
    go(sheet, 'b20');
    await sheet.settle();
    expect(sheet.nameBox().value).toBe('B20');
    expect(sheet.bar().value).toBe('far');
    expect(document.activeElement).toBe(sheet.input());

    go(sheet, "'My sheet'!A1:C3");
    await sheet.settle();
    expect(sheet.nameBox().value).toBe('A1:C3');
    expect(sheet.getByRole('tab', { selected: true }).textContent).toContain('My sheet');
  });

  it('says why it cannot go there', async () => {
    const sheet = await mount(filled());
    go(sheet, 'ZZ1');
    expect(sheet.getByRole('alert').textContent).toContain('no such cell');
    expect(sheet.nameBox().getAttribute('aria-invalid')).toBe('true');
    fireEvent.keyDown(sheet.nameBox(), { key: 'Escape' });
    expect(sheet.nameBox().value).toBe('A1');
  });

  it('edits the same text as the cell, and Enter writes and moves down', async () => {
    const sheet = await mount(filled());
    focusBar(sheet);
    typeBar(sheet, 'from the bar');
    expect(sheet.input().value).toBe('from the bar');
    barKey(sheet, 'Enter');
    await sheet.settle();

    expect(sheet.stored(1, 1)).toBe('from the bar');
    expect(sheet.nameBox().value).toBe('A2');
    expect(document.activeElement).toBe(sheet.input());
  });

  it('gives the old content back on Escape', async () => {
    const sheet = await mount(filled());
    focusBar(sheet);
    typeBar(sheet, 'no');
    barKey(sheet, 'Escape');
    await sheet.settle();

    expect(sheet.stored(1, 1)).toBe('first');
    expect(sheet.bar().value).toBe('first');
    expect(sheet.nameBox().value).toBe('A1');
  });

  it('commits on Tab, moves right and lets the Tab key on', async () => {
    const sheet = await mount(filled());
    focusBar(sheet);
    typeBar(sheet, 'tabbed');
    const kept = barKey(sheet, 'Tab');
    await sheet.settle();

    expect(kept).toBe(true);
    expect(sheet.stored(1, 1)).toBe('tabbed');
    expect(sheet.nameBox().value).toBe('B1');
  });

  it('shows the reason of a formula that cannot be read and stays', async () => {
    const sheet = await mount(filled());
    focusBar(sheet);
    typeBar(sheet, '=1+');
    barKey(sheet, 'Enter');
    await sheet.settle();

    expect(sheet.getByRole('alert').textContent).toContain('This formula cannot be read');
    expect(sheet.bar().value).toBe('=1+');
    expect(sheet.nameBox().value).toBe('A1');
    expect(sheet.stored(1, 1)).toBe('first');
  });

  // Enter of an input method picks a candidate. Safari sends it after the composition, as code 229.
  it.each([{ isComposing: true }, { keyCode: 229 }])('leaves a composition its Enter in the name box and in the bar: %o', async (composing) => {
    const sheet = await mount(filled());
    act(() => sheet.nameBox().focus());
    fireEvent.change(sheet.nameBox(), { target: { value: 'b20' } });
    fireEvent.keyDown(sheet.nameBox(), { key: 'Enter', ...composing });
    await sheet.settle();
    expect(sheet.nameBox().value).toBe('b20');

    fireEvent.keyDown(sheet.nameBox(), { key: 'Escape' });
    focusBar(sheet);
    typeBar(sheet, 'half');
    barKey(sheet, 'Enter', composing);
    await sheet.settle();
    expect(sheet.stored(1, 1)).toBe('first');
    expect(sheet.bar().value).toBe('half');
  });
});
