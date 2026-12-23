import { act, fireEvent } from '@testing-library/react';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mount, person, room, useGridSize } from './support/mount';
import { StandInText } from './support/standInText';

useGridSize(beforeAll, afterAll);

/** Ada types in C1 while the text functions load; Bea can change the same document. */
async function loading() {
  const text = new StandInText('loading');
  const sheet = await mount(room(undefined, text));
  const bea = await person(sheet.h, 'bea');
  const insertRowOnTop = async () => {
    act(() => void bea.model().actions.insertRows('s1', 1, 1));
    await sheet.settle(180);
  };
  const ready = async () => {
    act(() => text.setStatus('ready'));
    await sheet.settle();
  };
  sheet.click(1, 3);
  return { sheet, bea, insertRowOnTop, ready };
}

describe('a formula typed while the text functions load', () => {
  it('follows the rows that moved meanwhile once they are ready', async () => {
    const { sheet, insertRowOnTop, ready } = await loading();
    sheet.type('=A2');
    await insertRowOnTop();
    await ready();

    expect(sheet.bar().value).toBe('=A3');
    sheet.key('Enter');
    await sheet.settle();
    expect(sheet.stored(2, 3)).toBe('=`r2,c1`');
  });

  it('keeps what was typed after a change as it was typed', async () => {
    const { sheet, insertRowOnTop, ready } = await loading();
    sheet.type('=A2+');
    await insertRowOnTop();
    sheet.type('=A2+A1');
    await ready();

    expect(sheet.bar().value).toBe('=A3+A1');
  });

  it('follows rows that move after a plain text became a formula', async () => {
    const { sheet, insertRowOnTop, ready } = await loading();
    sheet.type('x');
    await insertRowOnTop();
    sheet.type('=A2');
    await ready();

    expect(sheet.bar().value).toBe('=A2');
    await insertRowOnTop();
    expect(sheet.bar().value).toBe('=A3');
  });

  // `null` is a row inserted on top by the other person: a reference moves one down for each that
  // came after it was typed. `|` is the caret, which is at the end where there is none.
  it.each([
    ['moves what came before two changes twice and what came between them once', ['=A2', null, '=A2+A1', null], '=A4+A2'],
    ['leaves a formula typed anew after the change as it was typed', ['=A2', null, '=A9'], '=A9'],
    ['keeps the age of what stays around an edit in the middle', ['=A2+A5', null, '=A7|+A5', null], '=A8+A7'],
    ['keeps the age of what a deletion between two changes leaves alone', ['=A2+A5', null, '=A2', null], '=A4'],
    ['takes a reference that a deletion changed as typed then', ['=A25', null, '=A2', null], '=A3'],
    ['gives a reference typed in two parts the age of the last', ['=A', null, '=A2'], '=A2'],
    ['keeps the age of what a deletion in front of it leaves', ['=A2+A5', null, '=|A5', null], '=A7'],
    ['does so for a deletion key by key', ['=A2+A5', null, '=A2|A5', '=A|A5', '=|A5', null], '=A7'],
    ['keeps the age of what something is put in front of', ['=A2', null, '=A9+|A2', null], '=A10+A4'],
    ['does so when it is put there key by key', ['=A2', null, '=A|A2', '=A9|A2', '=A9+|A2', null], '=A10+A4'],
    ['tells two references that read the same apart', ['=A5', null, '=A5+|A5', null], '=A6+A7'],
    ['takes two parts of a text that a deletion joins as typed then', ['=A2+5', null, '=A2|5', null], '=A26'],
    ['takes back what was typed too much', ['=A2', null, '=A25', null, '=A2'], '=A4'],
    ['leaves what only looks like a reference in a text', ['=A2&"A2"', null], '=A3&"A2"'],
  ])('%s', async (_what, steps, written) => {
    const { sheet, insertRowOnTop, ready } = await loading();
    for (const step of steps) {
      if (step === null) await insertRowOnTop();
      else sheet.type(step.replace('|', ''), step.includes('|') ? step.indexOf('|') : step.length);
    }
    await ready();

    expect(sheet.bar().value).toBe(written);
  });

  it.each([
    ['=A2', '=A2'],
    ['=A2', '=A2+5'],
    ['=A2', '=A2+A1'],
    ['=SUM(A1:A2)', '=SUM(A1:A2)+5'],
  ])('points at its cell again when a deleted row comes back: %s, then %s', async (before, after) => {
    const { sheet, bea, ready } = await loading();
    sheet.type(before);
    const { model } = bea;
    act(() => void model().actions.deleteRows('s1', 2, 2));
    await sheet.settle(180);
    if (after !== before) sheet.type(after);
    act(() => void model().undo());
    await sheet.settle(180);
    await ready();

    expect(sheet.bar().value).toBe(after);
  });

  it('moves a formula composed after the first change with the second', async () => {
    const { sheet, insertRowOnTop, ready } = await loading();
    fireEvent.compositionStart(sheet.input());
    sheet.type('x');
    await insertRowOnTop();
    sheet.type('=A2');
    await insertRowOnTop();
    fireEvent.compositionEnd(sheet.input());
    await ready();

    expect(sheet.bar().value).toBe('=A3');
  });

  it('lets go of the old structure when no formula stands any more', async () => {
    const { sheet, insertRowOnTop, ready } = await loading();
    sheet.type('=A2');
    await insertRowOnTop();
    sheet.type('x');
    await insertRowOnTop();
    expect(sheet.text.structure.sheets[0][1].rows).toHaveLength(1002);
    sheet.type('=A2');
    await ready();

    expect(sheet.bar().value).toBe('=A2');
  });
});
