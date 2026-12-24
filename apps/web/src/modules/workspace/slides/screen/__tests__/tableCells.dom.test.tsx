import { describe, expect, it } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import { mount } from './support';
import { area, choose, deck, field, focused, key, over, point, put, said, table, tableChosen, words } from './tableSupport';

describe('the cells of a table', () => {
  it('are chosen by a press on a table that is chosen already', async () => {
    const view = await mount(deck());
    await point(view, 1, 2);
    expect([tableChosen(view), area(view)]).toStrictEqual([true, null]);
    await point(view, 1, 2);
    expect([tableChosen(view), area(view), focused(), said(view)]).toStrictEqual([true, '1 2 1 2', 'Table, row 2, column 3', 'row 2, column 3']);
  });

  it('take the keys from wherever the focus was', async () => {
    const view = await mount(deck());
    const button = view.getByRole('button', { name: 'Insert table' });
    button.focus();
    await choose(view, 1, 2);
    expect(focused()).toBe('Table, row 2, column 3');
    button.focus();
    await act(async () => void fireEvent.contextMenu(view.app(), over(2, 0)));
    await view.settle();
    await act(async () => void fireEvent.keyDown(document.activeElement!, { key: 'Escape' }));
    await view.settle();
    expect(focused()).toBe('Table, row 3, column 1');
  });

  it('are taken as an area by a drag or with Shift, each merge whole', async () => {
    const view = await mount(deck((model) => {
      const made = model.page('s1')!.elements.find((element) => element.kind === 'table')!;
      if (made.kind !== 'table') return;
      model.actions.merge('s1', made.id, { from: [made.rows[1].id, made.cols[1].id], to: [made.rows[1].id, made.cols[2].id] });
    }));
    await choose(view, 0, 0);
    await act(async () => {
      fireEvent.pointerDown(view.app(), over(0, 0));
      fireEvent.pointerMove(view.app(), over(1, 1));
      fireEvent.pointerUp(view.app(), over(1, 1));
    });
    expect(area(view)).toBe('0 0 1 2');
    await point(view, 2, 0, { shiftKey: true });
    expect(area(view)).toBe('0 0 2 0');
  });

  it('are walked with the arrows, and Escape goes to the table and then to nothing', async () => {
    const view = await mount(deck());
    await choose(view, 0, 0);
    await key(view, 'ArrowRight');
    await key(view, 'ArrowDown');
    expect([focused(), area(view)]).toStrictEqual(['Table, row 2, column 2', '1 1 1 1']);
    await key(view, 'ArrowRight', { shiftKey: true });
    expect([focused(), area(view)]).toStrictEqual(['Table, row 2, column 3', '1 1 1 2']);
    await key(view, 'Escape');
    expect([area(view), tableChosen(view)]).toStrictEqual([null, true]);
    expect(document.activeElement).toBe(view.box(table(view).id));
    await key(view, 'Escape');
    expect(tableChosen(view)).toBe(false);
  });

  it('open for typing by a double press, Enter or a letter, and Escape leaves the cell chosen', async () => {
    const view = await mount(deck());
    await choose(view, 1, 1);
    await key(view, 'Enter');
    await put(view, 'Budget');
    expect(words(view)).toStrictEqual({ '1,1': 'Budget' });
    await key(view, 'Escape');
    expect([field(view) === null, focused(), area(view)]).toStrictEqual([true, 'Table, row 2, column 2', '1 1 1 1']);
    await act(async () => void fireEvent.doubleClick(view.app(), over(2, 3)));
    await view.settle();
    await put(view, 'Owner');
    expect(words(view)).toStrictEqual({ '1,1': 'Budget', '2,3': 'Owner' });
    await key(view, 'Escape');
    await key(view, 'x');
    expect(field(view) === null).toBe(false);
  });

  it('take the text with a press from one to another', async () => {
    const view = await mount(deck());
    await choose(view, 0, 0);
    await key(view, 'F2');
    await put(view, 'Task');
    await point(view, 0, 1);
    await put(view, 'Due');
    expect(words(view)).toStrictEqual({ '0,0': 'Task', '0,1': 'Due' });
    await point(view, 2, 1, { shiftKey: true });
    expect([field(view) === null, area(view)]).toStrictEqual([true, '0 1 2 1']);
  });

  it('are left one by one with Tab, over covered ones, and a new row comes after the last', async () => {
    const view = await mount(deck((model) => {
      const made = model.page('s1')!.elements.find((element) => element.kind === 'table')!;
      if (made.kind !== 'table') return;
      model.actions.merge('s1', made.id, { from: [made.rows[2].id, made.cols[1].id], to: [made.rows[2].id, made.cols[3].id] });
    }));
    await choose(view, 1, 3);
    await key(view, 'Tab');
    expect(focused()).toBe('Table, row 3, column 1');
    await key(view, 'Tab');
    expect(focused()).toBe('Table, row 3, column 2');
    await key(view, 'Tab', { shiftKey: true });
    expect(focused()).toBe('Table, row 3, column 1');
    await key(view, 'Tab');
    await key(view, 'Enter');
    await put(view, 'Last');
    await key(view, 'Tab');
    expect([table(view).rows.length, said(view)]).toStrictEqual([4, '1 row inserted. row 4, column 1']);
    await put(view, 'New');
    expect(words(view)).toStrictEqual({ '2,1': 'Last', '3,0': 'New' });
  });

  it('are left with Tab also from a list item, which is indented from the toolbar', async () => {
    const view = await mount(deck());
    await choose(view, 0, 0);
    await key(view, 'Enter');
    await act(async () => void fireEvent.click(view.getByRole('button', { name: 'Bulleted list' })));
    await view.settle();
    await act(async () => void fireEvent.click(view.getByRole('button', { name: 'Increase level' })));
    await view.settle();
    await put(view, 'Plan');
    await key(view, 'Home');
    // Before the words of an item too, where the key would indent in a text box.
    await key(view, 'Tab');
    await put(view, 'Next');
    expect([words(view), table(view).cells[0].bodies[0].paragraphs[0].style.level]).toStrictEqual([{ '0,0': 'Plan', '0,1': 'Next' }, 1]);
    // In the first cell there is none before: the key leaves, and the list keeps its level.
    await key(view, 'Tab', { shiftKey: true });
    await act(async () => void fireEvent.keyDown(field(view), { key: 'Tab', shiftKey: true }));
    await view.settle();
    expect(table(view).cells[0].bodies[0].paragraphs[0].style.level).toBe(1);
  });

  it('are left with Tab from an empty list item', async () => {
    const view = await mount(deck());
    await choose(view, 0, 0);
    await key(view, 'Enter');
    await act(async () => void fireEvent.click(view.getByRole('button', { name: 'Bulleted list' })));
    await view.settle();
    await key(view, 'Tab');
    await put(view, 'Next');
    expect([words(view), table(view).cells[0].bodies[0].paragraphs[0].style.level]).toStrictEqual([{ '0,1': 'Next' }, 0]);
  });

  it('lose their words with Delete, all in one step', async () => {
    const view = await mount(deck());
    await choose(view, 0, 0);
    for (const word of ['One', 'Two']) {
      await key(view, 'Enter');
      await put(view, word);
      await key(view, 'Tab');
      await key(view, 'Escape');
    }
    await choose(view, 0, 0);
    await key(view, 'ArrowRight', { shiftKey: true });
    await key(view, 'Delete');
    expect([words(view), said(view), table(view).rows.length]).toStrictEqual([{}, 'Cell text deleted', 3]);
    await key(view, 'z', { ctrlKey: true });
    expect(words(view)).toStrictEqual({ '0,0': 'One', '0,1': 'Two' });
  });
});
