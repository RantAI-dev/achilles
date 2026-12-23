import { describe, expect, it } from 'bun:test';
import { act, fireEvent, within } from '@testing-library/react';
import { selectRange } from '../selection';
import { key, mount, type, wait, type Harness } from './harness';
import { num, text } from './paintScene';

const grid = (h: Harness) => h.container.querySelector('[role="grid"]') as HTMLElement;
const rowIndexes = (h: Harness) => [...grid(h).querySelectorAll('[role="row"]')].map((row) => Number(row.getAttribute('aria-rowindex')));
/** The cell the textarea says is active. */
const active = (h: Harness) => grid(h).querySelector(`[id="${h.textarea.getAttribute('aria-activedescendant')}"]`);
const settle = () => wait(200);

describe('the hidden grid', () => {
  it('names itself and says how large it is', async () => {
    const h = mount({ props: { readOnly: true } });
    await settle();
    const attributes = Object.fromEntries([...grid(h).attributes].map((a) => [a.name, a.value]));
    expect(attributes).toMatchObject({
      role: 'grid',
      'aria-label': 'Budget',
      'aria-rowcount': '101',
      'aria-colcount': '27',
      'aria-readonly': 'true',
      'aria-multiselectable': 'true',
    });
    expect(h.textarea.getAttribute('aria-controls')).toBe(grid(h).id);
  });

  it('holds the visible window with headers', async () => {
    const h = mount();
    await settle();
    // The header row, then the ten rows in view.
    expect(rowIndexes(h)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const rows = within(grid(h)).getAllByRole('row');
    expect(within(rows[0]).getAllByRole('columnheader').map((c) => c.textContent)).toEqual(['', 'A', 'B', 'C', 'D', 'E']);
    expect(within(rows[2]).getByRole('rowheader').textContent).toBe('2');
    const cell = within(rows[2]).getAllByRole('gridcell')[1];
    expect([cell.getAttribute('aria-colindex'), cell.getAttribute('aria-selected'), cell.textContent]).toEqual(['3', 'true', 'hello']);
    expect(within(rows[2]).getAllByRole('gridcell')[0].getAttribute('aria-selected')).toBe('false');
  });

  it('catches up after scrolling ends, not while it goes on', async () => {
    const h = mount();
    await settle();
    for (const top of [200, 600, 1000]) {
      h.scroller.scrollTop = top;
      fireEvent.scroll(h.scroller);
      await wait(30);
      expect(rowIndexes(h)).toContain(6);
    }
    await settle();
    expect(rowIndexes(h)).toContain(52);
    expect(rowIndexes(h)).not.toContain(6);
  });

  it('spans a merge once', async () => {
    const h = mount({ sheet: { merges: [{ top: 4, left: 2, bottom: 6, right: 3 }], cells: { '4,2': text('merged') } } });
    await settle();
    const cell = within(grid(h)).getByText('merged');
    expect([cell.getAttribute('aria-rowspan'), cell.getAttribute('aria-colspan'), cell.getAttribute('aria-colindex')]).toEqual(['3', '2', '3']);
    const rows = within(grid(h)).getAllByRole('row');
    expect(within(rows[5]).getAllByRole('gridcell').map((c) => c.getAttribute('aria-colindex'))).toEqual(['2', '5', '6']);
  });

  it('always holds the active cell the textarea points at', async () => {
    const h = mount();
    expect(active(h)?.textContent).toBe('hello');
    await settle();
    h.scroller.scrollTop = 1000;
    h.scroller.scrollLeft = 1500;
    fireEvent.scroll(h.scroller);
    await settle();
    expect(rowIndexes(h)).toContain(3);
    expect(active(h)?.textContent).toBe('hello');
    act(() => h.handle().reveal({ row: 2, col: 2 }));
    h.controls.set({ selection: selectRange([], { row: 90, col: 20 }, { row: 90, col: 20 }) });
    expect(active(h)?.getAttribute('aria-colindex')).toBe('21');
  });
});

describe('the textarea name', () => {
  it('is the active cell, its text and its state', async () => {
    const h = mount({
      select: [4, 2],
      sheet: { cells: { '4,2': { ...num('1,234.50'), pending: true }, '5,2': { text: '#DIV/0!', kind: 'error', style: null } } },
    });
    expect(h.textarea.getAttribute('aria-label')).toBe('B4, 1,234.50, being calculated');
    key(h.textarea, 'ArrowDown');
    expect(h.textarea.getAttribute('aria-label')).toBe('B5, #DIV/0!, error');
    key(h.textarea, 'ArrowDown');
    expect(h.textarea.getAttribute('aria-label')).toBe('B6, blank');
  });

  it('follows a change of contents', async () => {
    let value = 'before';
    const h = mount({ sheet: { cell: () => text(value) } });
    await settle();
    value = 'after';
    h.controls.emit('cells');
    await settle();
    expect(h.textarea.getAttribute('aria-label')).toBe('B2, after');
  });

  it('is described with the way out of the grid', () => {
    const h = mount();
    const id = h.textarea.getAttribute('aria-describedby') as string;
    expect(h.container.querySelector(`[id="${id}"]`)?.textContent).toContain('Press Escape, then Tab');
    expect(grid(h).getAttribute('aria-describedby')).toBe(id);
  });
});

describe('the selection announcement', () => {
  const said = (h: Harness) => h.container.querySelector('[aria-live="polite"]')?.textContent;

  it('says a range once it settles, and nothing for one cell', async () => {
    const h = mount();
    expect(said(h)).toBe('');
    key(h.textarea, 'ArrowRight', { shiftKey: true });
    key(h.textarea, 'ArrowDown', { shiftKey: true });
    expect(said(h)).toBe('');
    await wait(650);
    expect(said(h)).toBe('B2 to C3 selected');
    key(h.textarea, 'ArrowDown');
    await wait(650);
    expect(said(h)).toBe('');
  });

  it('does not call a merge a range', async () => {
    const h = mount({ sheet: { merges: [{ top: 2, left: 2, bottom: 3, right: 3 }] } });
    await wait(650);
    expect(said(h)).toBe('');
    type(h.textarea, 'a');
  });
});
