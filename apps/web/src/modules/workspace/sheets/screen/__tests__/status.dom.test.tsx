import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent, waitFor, within } from '@testing-library/react';
import { REFUSAL_TEXT } from '../refusalText';
import { mount, room, useGridSize, type Mounted } from './support/mount';
import { StandInText } from './support/standInText';

useGridSize(beforeAll, afterAll);

const status = (view: Mounted) => view.getByRole('group', { name: 'Status' });
const said = (view: Mounted) => status(view).textContent ?? '';

const numbers = () =>
  room((model) => {
    model.actions.setCells(model.raw.order[0], [
      [1, 1, 1],
      [2, 1, 2],
      [3, 1, 6],
      [4, 1, 'text'],
      [5, 1, true],
    ]);
  });

describe('the status line', () => {
  test('sums up the selected numbers when there are several', async () => {
    const view = await mount(numbers());
    expect(said(view)).not.toContain('Sum');
    view.click(5, 1, { shiftKey: true });
    await view.settle();
    for (const part of ['Sum: 9', 'Average: 3', 'Count: 3', 'Smallest: 1', 'Largest: 6']) expect(said(view)).toContain(part);
    view.click(3, 1);
    view.click(5, 2, { shiftKey: true });
    expect(said(view)).not.toContain('Sum');
  });

  test('takes what formulas calculate to', async () => {
    const view = await mount(numbers());
    view.click(1, 2);
    view.type('=SUM(A1:A3)');
    view.key('Enter');
    await view.settle(180);
    view.click(1, 1);
    view.click(1, 2, { shiftKey: true });
    await view.settle();
    expect(said(view)).toContain('Sum: 10');
  });

  test('says that it calculates only when that takes more than a moment', async () => {
    const view = await mount(numbers());
    view.calc.held = true;
    view.type('5');
    view.key('Enter');
    await view.settle(20);
    expect(said(view)).not.toContain('Calculating');
    await waitFor(() => expect(said(view)).toContain('Calculating'));
  });

  test('says that the calculation failed and tries again', async () => {
    const given = numbers();
    given.calc.broken = true;
    const view = await mount(given);
    await waitFor(() => expect(said(view)).toContain('Could not be calculated'));
    given.calc.broken = false;
    fireEvent.click(within(status(view)).getByRole('button', { name: 'Try formulas again' }));
    await view.settle(180);
    expect(said(view)).not.toContain('Could not be calculated');
  });

  test('says that formulas cannot be edited and tries again', async () => {
    const text = new StandInText();
    const view = await mount(room(undefined, text));
    await act(() => void text.setStatus('failed'));
    expect(said(view)).toContain('Formulas cannot be edited now');
    fireEvent.click(within(status(view)).getByRole('button', { name: 'Try formulas again' }));
    expect(text.retries).toBe(1);
  });

  test('offers no other try for text functions that cannot come', async () => {
    const text = Object.assign(new StandInText(), { canRetry: () => false });
    const view = await mount(room(undefined, text));
    await act(() => void text.setStatus('failed'));
    expect(said(view)).toContain('Formulas cannot be edited now');
    expect(within(status(view)).queryByRole('button') === null).toBe(true);
  });

  test('still offers it when the calculation can be tried again', async () => {
    const given = room(undefined, Object.assign(new StandInText('failed'), { canRetry: () => false }));
    given.calc.broken = true;
    const view = await mount(given);
    await waitFor(() => expect(said(view)).toContain('Formulas are not calculated'));
    given.calc.broken = false;
    fireEvent.click(within(status(view)).getByRole('button', { name: 'Try formulas again' }));
    await view.settle(180);
    expect(said(view)).not.toContain('Formulas are not calculated');
  });

  test('shows the progress of a split change, which is not started twice', async () => {
    const view = await mount(
      room((model) => {
        const sheet = model.raw.order[0];
        for (let part = 0; part < 2; part += 1) {
          model.actions.setCells(sheet, Array.from({ length: 3000 }, (_, i) => [1 + ((part * 3000 + i) % 1000), 1 + Math.floor((part * 3000 + i) / 1000), 1] as const));
        }
      }),
    );
    fireEvent.pointerDown(view.input().parentElement as HTMLElement, { clientX: 10, clientY: 12, button: 0, pointerId: 1, pointerType: 'mouse' });
    fireEvent.pointerUp(view.input().parentElement as HTMLElement, { clientX: 10, clientY: 12, button: 0, pointerId: 1, pointerType: 'mouse' });
    view.key('Delete');
    expect(view.getByRole('progressbar', { name: 'Writing the change' })).toBeTruthy();
    view.key('b', { ctrlKey: true });
    expect(view.getByRole('alert').textContent).toBe('Wait for the last change to finish');
    await waitFor(() => expect(view.queryByRole('progressbar') === null).toBe(true));
    await view.settle(180);
    expect([view.stored(1, 1), view.stored(1000, 6)]).toEqual([undefined, undefined]);
  });
});

test('every refusal has its own plain words', () => {
  const texts = Object.values(REFUSAL_TEXT);
  expect(new Set(texts).size).toBe(texts.length);
  expect(texts.filter((text) => text.includes('!') || !/^[A-Z]/.test(text))).toEqual([]);
});
