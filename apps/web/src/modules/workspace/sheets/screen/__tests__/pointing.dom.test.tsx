import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { fireEvent } from '@testing-library/react';
import { canPoint, referenceTo } from '../pointing';
import { at, mount, room, useGridSize, type Mounted } from './support/mount';

useGridSize(beforeAll, afterAll);

const surface = (view: Mounted) => view.input().parentElement as HTMLElement;
const value = (view: Mounted) => view.input().value;
const PRESS = { button: 0, pointerId: 1, pointerType: 'mouse' };

function drag(view: Mounted, from: [number, number], to: [number, number]) {
  fireEvent.pointerDown(surface(view), { ...at(...from), ...PRESS });
  fireEvent.pointerMove(surface(view), { ...at(...to), ...PRESS });
  fireEvent.pointerUp(surface(view), { ...at(...to), ...PRESS });
}

describe('where a reference can stand', () => {
  test('is after the equals sign, an operator, a bracket or a separator', () => {
    const open = ['=|', '=1+|', '=A1*|', '=SUM(|', '=SUM(A1,|', '=A1:|', '=A1<|', '="a"&|', '= |', '=SUM( |)'];
    const closed = ['|', 'a+|', '=1|', '=A1|', '="a+|', "='a+|", '=SUM(A1)|', '=+|1', '=|A1', '1+|'];
    const at = (text: string) => canPoint(text.replace('|', ''), text.indexOf('|'));
    expect(open.filter((text) => !at(text))).toEqual([]);
    expect(closed.filter(at)).toEqual([]);
  });

  test('is written as a cell, an area, whole lines and with its sheet', () => {
    const size = { rowCount: 100, colCount: 10 };
    const name = (area: [number, number, number, number], sheet?: string) => {
      const [top, left, bottom, right] = area;
      return referenceTo({ top, left, bottom, right }, size, [], sheet);
    };
    expect(name([3, 2, 3, 2])).toBe('B3');
    expect(name([2, 2, 5, 3])).toBe('B2:C5');
    expect(name([1, 3, 100, 4])).toBe('C:D');
    expect(name([3, 1, 3, 10])).toBe('3:3');
    expect(name([1, 1, 1, 1], 'Data')).toBe('Data!A1');
    expect(name([1, 1, 1, 1], "Bob's data")).toBe("'Bob''s data'!A1");
    expect(name([1, 1, 1, 1], 'A1')).toBe("'A1'!A1");
    expect(referenceTo({ top: 1, left: 1, bottom: 2, right: 2 }, size, [{ top: 1, left: 1, bottom: 2, right: 2 }])).toBe('A1');
  });
});

describe('pointing in a formula', () => {
  test('a click puts a reference in the text and another replaces it', async () => {
    const view = await mount();
    view.type('=');
    view.click(3, 2);
    expect([value(view), view.bar().value, view.input().selectionStart]).toEqual(['=B3', '=B3', 3]);
    view.click(4, 3);
    expect(value(view)).toBe('=C4');
    view.type('=C4+');
    drag(view, [2, 2], [5, 3]);
    expect(value(view)).toBe('=C4+B2:C5');
    view.key('Enter');
    await view.settle();
    expect(view.stored(1, 1)).toStartWith('=`');
  });

  test('a click after a finished part writes the formula instead', async () => {
    const view = await mount();
    view.type('=1');
    view.click(3, 2);
    await view.settle();
    expect(view.stored(1, 1)).toBe('=1');
    expect(view.nameBox().value).toBe('B3');
  });

  test('the arrow keys point as well', async () => {
    const view = await mount();
    view.type('=');
    view.key('ArrowDown');
    view.key('ArrowRight');
    expect(value(view)).toBe('=B2');
  });

  test('a column header gives the whole column', async () => {
    const view = await mount();
    view.type('=SUM(');
    fireEvent.pointerDown(surface(view), { clientX: 298, clientY: 12, ...PRESS });
    fireEvent.pointerUp(surface(view), { clientX: 298, clientY: 12, ...PRESS });
    expect(value(view)).toBe('=SUM(C:C');
  });

  test('from the formula bar, which keeps the text', async () => {
    const view = await mount();
    fireEvent.focus(view.bar());
    fireEvent.change(view.bar(), { target: { value: '=' } });
    view.click(2, 2);
    expect(view.bar().value).toBe('=B2');
  });

  test('a tab clicked meanwhile keeps the edit and names the sheet', async () => {
    const view = await mount(room((model) => void model.actions.addSheet('My data')));
    view.click(2, 1);
    view.type('=');
    fireEvent.click(view.getByRole('tab', { name: 'My data' }));
    view.click(3, 2);
    expect([value(view), view.bar().value]).toEqual(["='My data'!B3", "='My data'!B3"]);
    view.type("='My data'!B3+");
    fireEvent.click(view.getByRole('tab', { name: 'Sheet1' }));
    view.click(1, 1);
    expect(value(view)).toBe("='My data'!B3+A1");
    fireEvent.click(view.getByRole('tab', { name: 'My data' }));
    view.key('Enter');
    await view.settle(180);
    expect(view.getByRole('tab', { name: 'Sheet1' }).getAttribute('aria-selected')).toBe('true');
    expect(view.nameBox().value).toBe('A3');
    expect(view.stored(2, 1)).toContain('!');
    expect(view.stored(1, 1)).toBeUndefined();
  });
});
