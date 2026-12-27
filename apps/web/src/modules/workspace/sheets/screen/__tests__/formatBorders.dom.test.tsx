import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MAX_STYLES } from '../../model/limits';
import { partDone, REFUSAL_TEXT } from '../refusalText';
import { at, mount, room, useGridSize, type Mounted } from './support/mount';
import { rowHeader, surface } from './support/others';
import { button, select, style, undo } from './support/toolbar';

useGridSize(beforeAll, afterAll);

const border = (view: Mounted, row: number, col: number) => style(view, row, col)?.border;
const thin = { style: 'thin' as const };

async function open(view: Mounted) {
  await userEvent.click(button(view, 'Borders'));
  return within(await view.findByRole('dialog', { name: 'Borders' }));
}

async function closed(view: Mounted) {
  await view.settle(120);
  expect(view.queryByRole('dialog') === null).toBe(true);
  expect(document.activeElement).toBe(view.input());
}

async function choose(view: Mounted, name: string) {
  await userEvent.click((await open(view)).getByRole('button', { name }));
  await closed(view);
}

/** What the sheet holds as styles of cells, of rows and of columns. */
const held = (view: Mounted) =>
  view.serverModel((model) => {
    const sheet = model.raw.sheets.get(model.raw.order[0])!;
    const styled = (props: ReadonlyMap<string, { style?: string }>) => [...props.values()].filter((one) => one.style).length;
    return [sheet.cellStyles.size, styled(sheet.rowProps), styled(sheet.colProps)];
  });

describe('borders', () => {
  test('the choices are offered, and one press is one step to undo', async () => {
    const view = await mount();
    await select(view, 2, 2, { row: 3, col: 3 });
    const popup = await open(view);
    const names = ['All', 'Inner', 'Horizontal', 'Vertical', 'Outer', 'Top', 'Bottom', 'Left', 'Right', 'No'];
    for (const name of names) expect(popup.getByRole('button', { name: new RegExp(`^${name} borders?$`) })).toBeTruthy();
    await userEvent.click(popup.getByRole('button', { name: 'Outer borders' }));
    await closed(view);
    expect([border(view, 2, 2), border(view, 3, 3), border(view, 1, 2)]).toEqual([
      { top: thin, left: thin },
      { bottom: thin, right: thin },
      undefined,
    ]);
    await undo(view);
    expect([border(view, 2, 2), border(view, 3, 3)]).toEqual([undefined, undefined]);
  });

  test('line style and colour are kept for the next use', async () => {
    const view = await mount();
    await select(view, 2, 2);
    let popup = await open(view);
    expect(popup.getByRole('button', { name: 'Thin line' }).getAttribute('aria-pressed')).toBe('true');
    await userEvent.click(popup.getByRole('button', { name: 'Dashed line' }));
    await userEvent.click(popup.getByRole('button', { name: 'Red' }));
    await userEvent.click(popup.getByRole('button', { name: 'Bottom border' }));
    await closed(view);
    const dashed = { style: 'dashed' as const, color: '#D93025' };
    expect(border(view, 2, 2)).toEqual({ bottom: dashed });
    await select(view, 5, 3);
    popup = await open(view);
    expect(['Dashed line', 'Red'].map((name) => popup.getByRole('button', { name }).getAttribute('aria-pressed'))).toEqual(['true', 'true']);
    await userEvent.click(popup.getByRole('button', { name: 'Top border' }));
    await closed(view);
    expect(border(view, 5, 3)).toEqual({ top: dashed });
  });

  test('none on a cell takes the line its neighbour holds, in the same step', async () => {
    const view = await mount(
      room((model) => void model.actions.setStyle(model.raw.order[0], { top: 1, left: 1, bottom: 1, right: 1 }, { border: { bottom: thin } })),
    );
    await select(view, 2, 1);
    await choose(view, 'No borders');
    expect(border(view, 1, 1)).toBeUndefined();
    await undo(view);
    expect(border(view, 1, 1)).toEqual({ bottom: thin });
  });

  test.each([
    ['a row', (view: Mounted) => fireEvent.pointerDown(surface(view), { ...rowHeader(3), button: 0, pointerId: 1, pointerType: 'mouse' }), [0, 1, 0]],
    ['a column', (view: Mounted) => fireEvent.pointerDown(surface(view), { clientX: at(1, 2).clientX, clientY: 12, button: 0, pointerId: 1, pointerType: 'mouse' }), [0, 0, 1]],
  ])('of %s are set on it and not on its cells', async (_, pick, styles) => {
    const view = await mount();
    await select(view, 1, 1);
    pick(view);
    fireEvent.pointerUp(surface(view), { button: 0, pointerId: 1, pointerType: 'mouse' });
    await act(() => void view.input().focus());
    await choose(view, 'All borders');
    expect(held(view)).toEqual(styles);
  });

  test('that do not all fit say so and can be taken back', async () => {
    const given = room();
    const styles = given.h.room.doc.getMap('styles');
    given.h.room.doc.transact(() => {
      // Room for two more styles, and the sides of an outline need more.
      for (let i = 0; i < MAX_STYLES - 2; i += 1) styles.set(`full${i}`, { numFmt: `0 "${i}"` });
    });
    const view = await mount(given);
    await select(view, 2, 2, { row: 4, col: 4 });
    await choose(view, 'Outer borders');
    const notices = within(view.getByRole('region', { name: 'Notices' }));
    expect(notices.queryByText(partDone(REFUSAL_TEXT.styles)) !== null).toBe(true);
    await userEvent.click(notices.getByRole('button', { name: 'Undo' }));
    await view.settle();
    expect([border(view, 2, 2), border(view, 4, 4), border(view, 2, 4)]).toEqual([undefined, undefined, undefined]);
  });
});
