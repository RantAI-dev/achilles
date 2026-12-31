import { describe, expect, it, mock } from 'bun:test';
import { fireEvent, render, screen } from '@testing-library/react';
import { phoneGrouping, PhoneViewChips, phoneViews } from '../PhoneViewChips';
import type { WorkView } from '../myWorkViews';

const v = (id: string, type: WorkView['type'], group: WorkView['group'] = 'due'): WorkView => ({ id, name: id, type, projectId: null, group });

describe('PhoneViewChips', () => {
  it('leaves timelines on the desktop and lists each view the way its type reads', () => {
    expect(phoneViews([v('t', 'table'), v('l', 'timeline')]).map((x) => x.id)).toEqual(['t']);
    expect(phoneGrouping(v('b', 'board', 'due'))).toBe('status');
    expect(phoneGrouping(v('c', 'calendar', 'project'))).toBe('due');
    expect(phoneGrouping(v('t', 'table', 'project'))).toBe('project');
  });

  it('keeps one row of three chips with the open view always in it', () => {
    const views = [v('A', 'table'), v('B', 'board'), v('C', 'calendar'), v('D', 'list')];
    const onSelect = mock(() => {});
    render(<PhoneViewChips views={views} current={views[3]} onSelect={onSelect} />);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['A', 'B', 'D']);
    expect(screen.getByRole('button', { name: '1 more views' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'B' }));
    expect(onSelect).toHaveBeenCalledWith('B');
  });
});
