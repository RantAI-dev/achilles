import { describe, expect, it } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import type { TableBox } from '../../deck';
import { boxes, mount } from './support';

type View = Awaited<ReturnType<typeof mount>>;

const shown = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const click = async (view: View, node: Element, detail = 1) => {
  await act(async () => void fireEvent.click(node, { detail }));
  await view.settle();
};
const table = (view: View) => boxes(view.h).find((box): box is TableBox => box.kind === 'table')!;
const said = (view: View) => view.find('[data-announce]').textContent;
const insert = async (view: View, size: string) => {
  await click(view, view.getByRole('button', { name: 'Insert table' }));
  await click(view, shown(`[aria-label="${size}"]`));
};

describe('a table is put on a slide', () => {
  it('of the size pointed at, in the middle, and chosen', async () => {
    const view = await mount();
    await click(view, view.getByRole('button', { name: 'Insert table' }));
    act(() => void fireEvent.pointerEnter(shown('[aria-label="4 by 3"]')));
    expect(shown('[data-table-size]').textContent).toBe('4 by 3');
    await click(view, shown('[aria-label="4 by 3"]'));
    const made = table(view);
    expect([made.cols.length, made.rows.length]).toStrictEqual([4, 3]);
    const [x, y, w, h] = made.frame;
    expect([w, h]).toStrictEqual([4 * 1_219_200, 3 * 370_840]);
    expect([x * 2 + w, y * 2 + h]).toStrictEqual([12_192_000, 6_858_000]);
    expect(view.find(`button[data-id="${made.id}"]`).getAttribute('aria-pressed')).toBe('true');
    expect(said(view)).toBe('Table added, 4 by 3');
  });

  it('of the size walked to with the arrow keys', async () => {
    const view = await mount();
    await click(view, view.getByRole('button', { name: 'Insert table' }), 0);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('1 by 1');
    for (const key of ['ArrowRight', 'ArrowRight', 'ArrowDown', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'ArrowUp']) view.key(key);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('2 by 1');
    view.key('End');
    view.key('ArrowDown');
    await click(view, document.activeElement!, 0);
    expect([table(view).cols.length, table(view).rows.length]).toStrictEqual([10, 2]);
    // Wider than the slide would take at the usual column width.
    expect(table(view).frame[2]).toBeLessThanOrEqual(12_192_000 * 0.9);
  });
});
