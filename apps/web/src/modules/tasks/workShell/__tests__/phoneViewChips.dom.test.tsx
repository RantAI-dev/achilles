import { describe, expect, it, mock } from 'bun:test';
import { fireEvent, render, screen, within } from '@testing-library/react';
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

  it('moves the chips that do not fit behind ⌄ instead of shrinking them, keeping the open view', () => {
    // A 180 px row; a chip is 40 px plus 10 px a letter, so only two of these fit beside ⌄.
    const proto = HTMLElement.prototype;
    const offset = Object.getOwnPropertyDescriptor(proto, 'offsetWidth');
    const client = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth');
    Object.defineProperty(proto, 'offsetWidth', { configurable: true, get(this: HTMLElement) { return 40 + (this.textContent ?? '').length * 10; } });
    Object.defineProperty(proto, 'clientWidth', { configurable: true, get: () => 180 });
    try {
      const views = [v('A', 'table'), v('B', 'board'), v('C', 'calendar'), v('D', 'list')];
      const onSelect = mock(() => {});
      render(<PhoneViewChips views={views} current={views[3]} onSelect={onSelect} />);
      expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['A', 'D']);
      expect(screen.getByRole('button', { name: '2 more views' })).toBeTruthy();
      fireEvent.click(screen.getByRole('tab', { name: 'A' }));
      expect(onSelect).toHaveBeenCalledWith('A');
    } finally {
      if (offset) Object.defineProperty(proto, 'offsetWidth', offset);
      delete (proto as { clientWidth?: number }).clientWidth;
      if (client) Object.defineProperty(Element.prototype, 'clientWidth', client);
    }
  });

  it('keeps the menu button out of the tab list, the open chip readable and names the view project', () => {
    const long = 'A very long view name that would squeeze the open chip';
    const views = [v('A', 'table'), v('B', 'board'), v('C', 'calendar'), { ...v('D', 'list'), name: long }];
    const project = { id: 'p1', name: 'Q4 Launch', color: '#e5534b' } as never;
    render(<PhoneViewChips views={views} current={views[3]} onSelect={() => {}} project={project} />);
    const list = screen.getByRole('tablist', { name: 'Views' });
    expect(Array.from(list.querySelectorAll('button')).every((b) => b.getAttribute('role') === 'tab')).toBe(true);
    expect(within(list).queryByRole('button', { name: /more view/ }) === null).toBe(true);
    expect(screen.getByRole('tab', { name: long }).className).toContain('shrink-0');
    expect(screen.getByText('Only Q4 Launch')).toBeTruthy();
  });
});
