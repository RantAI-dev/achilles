import { act } from '@testing-library/react';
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
  return { sheet, insertRowOnTop, ready };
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
});
