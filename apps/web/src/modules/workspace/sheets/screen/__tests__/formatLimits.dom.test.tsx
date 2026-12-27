import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { act, render } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import * as Y from 'yjs';
import { selectRange } from '../../grid/selection';
import { MAX_STYLES } from '../../model/limits';
import { Controller } from '../controller';
import { FormatToolbar } from '../format/FormatToolbar';
import { REFUSAL_TEXT } from '../refusalText';
import { Workbook } from '../workbook';
import { FakeCalc } from './support/fakeCalc';
import { mount, person, room, useGridSize } from './support/mount';
import { StandInText } from './support/standInText';
import { press, select, style } from './support/toolbar';

useGridSize(beforeAll, afterAll);

describe('what does not fit', () => {
  test('is refused as a whole and said at the cell', async () => {
    const given = room();
    const styles = given.h.room.doc.getMap('styles');
    given.h.room.doc.transact(() => {
      for (let i = 0; i < MAX_STYLES; i += 1) styles.set(`full${i}`, { numFmt: `0 "${i}"` });
    });
    const view = await mount(given);
    await select(view, 1, 1, { row: 2, col: 2 });
    await press(view, 'Bold');
    expect(view.getByRole('alert').textContent).toBe(REFUSAL_TEXT.styles);
    expect([style(view, 1, 1), style(view, 2, 2)]).toEqual([undefined, undefined]);
  });
});

describe('the toolbar draws', () => {
  test('again for a selection move or a change from the active cell alone', async () => {
    const { h } = room((model) => void model.actions.setCells(model.raw.order[0], [[1, 1, 1]]));
    const me = await person(h, 'ada');
    const controller = new Controller(me.session, new StandInText(), () => ({ year: 2026, month: 12, day: 23 }));
    const workbook = new Workbook(me.session.getSnapshot().doc as Y.Doc, new FakeCalc(), { editable: () => true });
    await act(async () => controller.attach(workbook));
    function Bar() {
      useSyncExternalStore(controller.signal.subscribe, controller.signal.version);
      return <FormatToolbar controller={controller} />;
    }
    render(<Bar />);
    const view = controller.view();
    spyOn(controller, 'view').mockReturnValue(view);
    const styles = spyOn(view, 'styleAt');
    const cells = spyOn(view, 'cellAt');
    const shown = spyOn(workbook.source(controller.sheetId), 'cell');
    const places = () => [...new Set(styles.mock.calls.map(([row, col]) => `${row}:${col}`))];

    await act(async () => controller.place(selectRange([], { row: 2, col: 2 }, { row: 1000, col: 26 })));
    expect([places(), cells.mock.calls.length, shown.mock.calls.length]).toEqual([['2:2'], 0, 0]);
    styles.mockClear();
    await act(async () => void workbook.model.actions.setStyle(view.id, { top: 1, left: 1, bottom: 1000, right: 26 }, { bold: true }));
    // The model reads cells for its own write; the toolbar asks the view for one place only.
    expect(places()).toEqual(['2:2']);
  });
});
