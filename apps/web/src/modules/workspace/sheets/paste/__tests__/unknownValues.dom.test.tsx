// Values only of formulas whose value was not known at the copy.
import { describe, expect, test } from 'bun:test';
import { at, headless } from './headless';

const PASTE_VALUES = { key: 'V', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false } as KeyboardEvent;

describe('values only', () => {
  test('leaves the target of a formula without a value, and says so', async () => {
    const editor = await headless((model, sheet) => model.actions.setCells(sheet, [[1, 1, '=1+1'], [1, 2, '=2+2'], [3, 1, 'old'], [3, 2, 'old']]));
    const view = editor.view();
    // The calculation has answered for B1, with an empty text, and not for A1.
    editor.calc.values.set(`${editor.sheet}/${view.rowAt(1)}:${view.colAt(2)}`, { value: '', text: '' });
    const clip = editor.take('copy', at(1, 1, 1, 2));
    editor.clipboard.keyDown!(PASTE_VALUES);
    await editor.paste(clip, 3, 1);
    expect([editor.stored(3, 1), editor.stored(3, 2)]).toEqual(['old', undefined]);
    expect(editor.texts()).toEqual(['Some formulas had no value yet, so their cells were left as they were.']);
  });
});
