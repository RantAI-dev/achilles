import { afterEach, describe, expect, it, mock } from 'bun:test';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { resetAllStores } from '../../../../store/resetRegistry';
import { expectAbsent } from '../../../../test/expectAbsent';
import { buildOutline, foldableItems, useOutlineFold, WorkOutline, type OutlineItem, type WorkOutlineProps } from '..';

afterEach(() => {
  cleanup();
  resetAllStores();
});

const row = (id: string, title: string, extra: Partial<OutlineItem> = {}): OutlineItem => ({
  id,
  key: id.toUpperCase(),
  title,
  kind: 'Task',
  isEpic: false,
  done: false,
  status: { label: 'To do', tone: 'cal-tone-gray' },
  canAddChild: true,
  ...extra,
});

const ITEMS = [
  row('w-1', 'Launch', { isEpic: true, kind: 'Epic', progress: { done: 1, total: 2 } }),
  row('w-2', 'Write page', { parentId: 'w-1' }),
  row('w-3', 'Check copy', { parentId: 'w-2' }),
  row('w-4', 'Book venue', { parentId: 'w-1', blockedReason: 'Waiting on W-2' }),
];

const Harness: React.FC<{ onOpen?: (id: string) => void; onAdd?: (id: string) => void; extra?: Partial<WorkOutlineProps> }> = ({ onOpen, onAdd, extra }) => {
  const fold = useOutlineFold('test');
  const nodes = buildOutline(ITEMS);
  return (
    <>
      <button type="button" onClick={() => fold.toggleAll(foldableItems(nodes))}>All</button>
      <WorkOutline label="Work" nodes={nodes} fold={fold} onOpen={onOpen ?? (() => {})} onAddChild={onAdd && ((item) => onAdd(item.id))} {...extra} />
    </>
  );
};
const rowOf = (title: string) => screen.getByRole('button', { name: title }).closest<HTMLElement>('[role="row"]')!;

describe('work outline', () => {
  it('closes one branch, then opens and closes them all', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    expect(rowOf('Check copy').getAttribute('aria-level')).toBe('3');
    await user.click(screen.getByRole('button', { name: 'Collapse Write page' }));
    expectAbsent(screen.queryByText('Check copy'));
    expect(rowOf('Write page').getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText('Book venue')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'All' }));
    expectAbsent(screen.queryByText('Book venue'));
    await user.click(screen.getByRole('button', { name: 'All' }));
    expect(screen.getByText('Check copy')).toBeTruthy();
  });

  it('moves and folds with the arrow keys and opens with Enter', async () => {
    const user = userEvent.setup();
    const onOpen = mock();
    render(<Harness onOpen={onOpen} />);
    screen.getByRole('button', { name: 'Launch' }).focus();
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(document.activeElement?.textContent).toBe('Check copy');
    await user.keyboard('{ArrowLeft}');
    expect(document.activeElement?.textContent).toBe('Write page');
    await user.keyboard('{ArrowLeft}');
    expectAbsent(screen.queryByText('Check copy'));
    await user.keyboard('{ArrowRight}{Enter}');
    expect(screen.getByText('Check copy')).toBeTruthy();
    expect(onOpen).toHaveBeenCalledWith('w-2');
  });

  it('adds work under epics and items, and stops at the third level', async () => {
    const user = userEvent.setup();
    const onAdd = mock();
    render(<Harness onAdd={onAdd} />);
    await user.click(screen.getByRole('button', { name: 'Add work to W-1' }));
    await user.click(screen.getByRole('button', { name: 'Add child to W-2' }));
    expect(onAdd.mock.calls).toEqual([['w-1'], ['w-2']]);
    expectAbsent(screen.queryByRole('button', { name: 'Add child to W-3' }));
  });

  it('says why blocked work cannot move and how far an epic is', () => {
    render(<Harness />);
    expect(within(rowOf('Book venue')).getByText('Blocked')).toBeTruthy();
    expect(rowOf('Book venue').textContent).toContain('To do. Waiting on W-2');
    expect(rowOf('Launch').textContent).toContain('1 of 2 done');
  });

  it('leaves the checkbox off a parent that is there only for context', () => {
    const Filtered: React.FC = () => (
      <WorkOutline label="Work" nodes={buildOutline([ITEMS[3]!], ITEMS)} fold={useOutlineFold('context')} onOpen={() => {}}
        selectedIds={new Set()} onToggleSelect={() => {}} />
    );
    render(<Filtered />);
    expect(screen.getByRole('checkbox', { name: 'Select W-4' })).toBeTruthy();
    expectAbsent(screen.queryByRole('checkbox', { name: 'Select W-1' }));
  });

  it.each([
    {},
    { showProject: true },
    { hideTeam: true, hidePriority: true },
    { showProject: true, columns: [{ key: 'start', label: 'Start', width: 80, render: () => '–' }] },
  ])('gives every row one cell per column with %p', (extra) => {
    render(<Harness onAdd={() => {}} extra={extra} />);
    const columns = screen.getAllByRole('columnheader').length;
    for (const title of ['Launch', 'Write page', 'Check copy']) {
      // Anything else in the row must leave the grid, or it pushes the cells one column over.
      const inGrid = [...rowOf(title).children].filter((child) => !child.classList.contains('absolute'));
      expect(inGrid).toHaveLength(columns);
    }
  });
});
