// An input method counts for the text of the edit alone, not for a name typed in another field.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import { mount, person, room, useGridSize, type Mounted } from './support/mount';
import { ShownText } from './support/shownText';

useGridSize(beforeAll, afterAll);

const FIELDS: [what: string, open: (view: Mounted) => HTMLElement][] = [
  ['the name box', (view) => view.nameBox()],
  [
    'the name of a tab',
    (view) => {
      fireEvent.doubleClick(view.getByRole('tab', { name: 'Other' }));
      return view.getByRole('textbox', { name: 'Sheet name' });
    },
  ],
];

const two = () => room((model) => void model.actions.addSheet('Other'), new ShownText());

describe.each(FIELDS)('an input method at work in %s', (_what, open) => {
  test('holds back no name that another person gives a sheet', async () => {
    const view = await mount(two());
    const other = await person(view.h, 'bo');
    fireEvent.compositionStart(open(view));
    act(() => void other.model().actions.renameSheet(other.model().raw.order[0], 'Plan'));
    await view.settle();
    expect(view.getByRole('tab', { name: 'Plan' })).toBeTruthy();
  });

  test('holds back no cell, also when it never says that it ended', async () => {
    const view = await mount(two());
    fireEvent.compositionStart(open(view));
    view.click(2, 2);
    view.type('Travel');
    view.unmount();
    await view.settle();
    expect(view.stored(2, 2)).toBe('Travel');
  });
});

describe('an input method at work in the formula bar', () => {
  test('keeps its text from being written when the screen goes', async () => {
    const view = await mount(two());
    view.click(2, 2);
    act(() => view.bar().focus());
    fireEvent.compositionStart(view.bar());
    fireEvent.change(view.bar(), { target: { value: 'にほ' } });
    view.unmount();
    await view.settle();
    expect(view.stored(2, 2)).toBeUndefined();
  });
});
