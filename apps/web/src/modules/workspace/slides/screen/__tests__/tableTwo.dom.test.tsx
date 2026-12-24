import { describe, expect, it } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import { mount, other, slidesOf } from './support';
import { area, choose, deck, field, focused, key, over, point, put, said, table, tableChosen, words, type View } from './tableSupport';

const press = async (view: View, node: Element) => {
  await act(async () => void fireEvent.click(node));
  await view.settle();
};
const item = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((each) => each.textContent === name)!;
const line = (view: View) => view.getByRole('status').textContent;

describe('a table that two people have open', () => {
  it('closes the text of a cell that the other merges away, and says why', async () => {
    const view = await mount(deck());
    const bea = await other(view.h);
    await choose(view, 0, 1);
    await key(view, 'Enter');
    await put(view, 'Mine');
    const made = table(view);
    await bea.does((model) => void model.actions.merge('s1', made.id, { from: [made.rows[0].id, made.cols[0].id], to: [made.rows[0].id, made.cols[1].id] }));
    await view.settle();
    expect([field(view) === null, line(view), area(view)]).toStrictEqual([true, 'That cell was merged into another one.', '0 0 0 1']);
    // The words went with the merge.
    expect(words(view)).toStrictEqual({ '0,0': 'Mine' });
    await bea.does((model) => void model.actions.unmerge('s1', made.id, { from: [made.rows[0].id, made.cols[0].id], to: [made.rows[0].id, made.cols[1].id] }));
    await view.settle();
    expect(words(view)).toStrictEqual({ '0,0': 'Mine' });
  });

  it('keeps the same cell chosen as rows come in above it, and drops the choice with its row', async () => {
    const view = await mount(deck());
    const bea = await other(view.h);
    await choose(view, 1, 1);
    const made = table(view);
    await bea.does((model) => void model.actions.insertRows('s1', made.id, made.rows[0].id, 1));
    await view.settle();
    expect([area(view), focused()]).toStrictEqual(['2 1 2 1', 'Table, row 3, column 2']);
    await bea.does((model) => void model.actions.deleteRows('s1', made.id, [made.rows[1].id]));
    await view.settle();
    expect([area(view), tableChosen(view), document.activeElement]).toStrictEqual([null, true, view.app()]);
  });

  it('ends the choice and an open menu when the other deletes the table', async () => {
    const view = await mount(deck());
    const bea = await other(view.h);
    await point(view, 0, 0);
    await act(async () => void fireEvent.contextMenu(view.app(), over(1, 1)));
    await view.settle();
    expect(item('Delete table') === undefined).toBe(false);
    const made = table(view);
    await bea.does((model) => void model.actions.remove('s1', [made.id]));
    await view.settle();
    expect([item('Delete table'), area(view), view.queryByRole('button', { name: 'Cell fill' })]).toStrictEqual([undefined, null, null]);
    // It comes back without the menu, which nobody asked for again.
    await bea.does((model) => void model.history.undo());
    await view.settle();
    await point(view, 0, 0);
    expect([tableChosen(view), item('Delete table')]).toStrictEqual([true, undefined]);
  });

  it('ends a drag over cells whose table goes, also when it comes back', async () => {
    const view = await mount(deck());
    const bea = await other(view.h);
    await choose(view, 0, 0);
    await act(async () => void fireEvent.pointerDown(view.app(), over(0, 0)));
    const made = table(view);
    await bea.does((model) => void model.actions.remove('s1', [made.id]));
    await view.settle();
    await bea.does((model) => void model.history.undo());
    await view.settle();
    await act(async () => void fireEvent.click(view.box(made.id)));
    await act(async () => void fireEvent.pointerMove(view.app(), over(2, 2)));
    await view.settle();
    expect([tableChosen(view), area(view)]).toStrictEqual([true, null]);
  });

  for (const what of ['rows', 'cols'] as const) {
    it(`holds up with every one of its ${what} deleted by two people at once, with only deleting left`, async () => {
      const view = await mount(deck());
      const [bea, cal] = [await other(view.h), await other(view.h, 'cal')];
      const made = table(view);
      const ids = made[what].map((track) => track.id);
      const drop = what === 'rows' ? 'deleteRows' : 'deleteCols';
      await act(async () => {
        bea.model.actions[drop]('s1', made.id, ids.slice(0, 1));
        cal.model.actions[drop]('s1', made.id, ids.slice(1));
        await view.h.settle();
      });
      await view.settle();
      expect(table(view)[what]).toHaveLength(0);
      const failed: unknown[] = [];
      const note = (event: ErrorEvent) => failed.push(event.error);
      window.addEventListener('error', note);
      await act(async () => void fireEvent.click(view.box(made.id)));
      await key(view, 'Enter');
      await key(view, 'x');
      await key(view, 'Delete', { ctrlKey: true });
      await act(async () => void fireEvent.doubleClick(view.app(), over(0, 0)));
      await choose(view, 0, 0);
      expect([field(view) === null, area(view), tableChosen(view)]).toStrictEqual([true, null, true]);
      for (const name of ['Cell fill', 'Borders', 'Border colour']) expect(view.queryByRole('button', { name }) === null).toBe(true);
      expect(view.queryByRole('button', { name: /^(Vertical place|Border width)/ }) === null).toBe(true);
      const usable = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].filter((each) => !each.hasAttribute('data-disabled')).map((each) => each.textContent);
      await press(view, view.getByRole('button', { name: 'Table' }));
      expect(usable()).toStrictEqual(['Delete table']);
      await act(async () => void fireEvent.keyDown(document.activeElement!, { key: 'Escape' }));
      await view.settle();
      await act(async () => void fireEvent.keyDown(view.box(made.id), { key: 'F10', shiftKey: true }));
      await view.settle();
      expect(usable()).toStrictEqual(['Delete table']);
      await press(view, item('Delete table'));
      window.removeEventListener('error', note);
      expect([table(view), failed]).toStrictEqual([undefined, []]);
    });
  }

  it('ends the choice and writes nothing once the right is taken', async () => {
    const view = await mount(deck());
    await choose(view, 0, 0);
    await press(view, view.getByRole('button', { name: 'Table' }));
    const before = table(view);
    await act(async () => view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    expect([item('Delete table'), area(view), view.queryByRole('button', { name: 'Table' }), table(view)]).toStrictEqual([undefined, null, null, before]);
  });
});

describe('undo of a table', () => {
  it('chooses the table again, also from another slide, and opens no text', async () => {
    const view = await mount(deck((model) => void slidesOf(2)(model)));
    await choose(view, 0, 0);
    await press(view, view.getByRole('button', { name: 'Table' }));
    await press(view, item('Delete table'));
    await press(view, view.options()[1]);
    await press(view, view.getByRole('button', { name: 'Undo' }));
    expect([view.open(), tableChosen(view), field(view) === null, area(view)]).toStrictEqual([1, true, true, null]);
    await point(view, 1, 1);
    await press(view, view.getByRole('button', { name: 'Table' }));
    await press(view, item('Insert row above'));
    await act(async () => void fireEvent.pointerDown(view.app(), { clientX: 20, clientY: 20, pointerId: 1, button: 0 }));
    await act(async () => void fireEvent.pointerUp(view.app(), { clientX: 20, clientY: 20, pointerId: 1, button: 0 }));
    expect(tableChosen(view)).toBe(false);
    await press(view, view.getByRole('button', { name: 'Undo' }));
    expect([table(view).rows.length, tableChosen(view), said(view) !== null]).toStrictEqual([3, true, true]);
  });
});
