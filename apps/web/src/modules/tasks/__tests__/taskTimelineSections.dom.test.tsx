import { afterEach, describe, expect, it, mock } from 'bun:test';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { TaskTimeline } from '../TaskTimeline';
import { computeTimelineWindow, WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import type { TaskItem } from '../../../types/achilles';
import { expectAbsent } from '../../../test/expectAbsent';

const task = (id: string): TaskItem =>
  ({ id, key: id.toUpperCase(), title: `Task ${id}`, completed: false, status: 'todo', startDate: WORKSPACE_TODAY_ISO, dueDate: WORKSPACE_TODAY_ISO, priority: 'medium', assigneeId: 'u1' }) as TaskItem;

describe('TaskTimeline sections', () => {
  it('labels each section, skips empty ones and opens a row', () => {
    const onOpen = mock(() => {});
    const tasks = [task('a'), task('b')];
    render(
      <TaskTimeline
        groups={[]}
        unlinked={[]}
        window={computeTimelineWindow(tasks.map((t) => ({ startDate: t.startDate, endDate: t.dueDate })))}
        sections={[
          { key: 'p1', label: 'Q4 Launch', tasks },
          { key: 'p2', label: 'Website', tasks: [] },
        ]}
        selectedId={null}
        onOpen={onOpen}
        fit
      />
    );
    expect(screen.getByRole('rowheader', { name: 'Q4 Launch' })).toBeTruthy();
    expectAbsent(screen.queryByText('Website'));
    expectAbsent(screen.queryByText('No epic'));
    fireEvent.click(within(screen.getAllByRole('row').find((r) => r.textContent?.includes('B'))!).getAllByText('Task b')[0]);
    expect(onOpen).toHaveBeenCalledWith('b');
  });

  it('says so when no section has dated work', () => {
    render(<TaskTimeline groups={[]} unlinked={[]} window={computeTimelineWindow([])} sections={[]} selectedId={null} onOpen={() => {}} emptyText="No work with dates in this view." />);
    expect(screen.getByText('No work with dates in this view.')).toBeTruthy();
  });

  describe('beside an open item', () => {
    const real = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    afterEach(() => {
      if (real) Object.defineProperty(HTMLElement.prototype, 'clientWidth', real);
    });

    it('narrows the names in a small panel, keeps titles inside it and opens rows from the keyboard', () => {
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 480 });
      const onOpen = mock(() => {});
      const late = { ...task('c'), startDate: '2026-12-01', dueDate: '2026-12-02' } as TaskItem;
      const tasks = [task('a'), late];
      render(
        <TaskTimeline
          groups={[]}
          unlinked={[]}
          window={computeTimelineWindow(tasks.map((t) => ({ startDate: t.startDate, endDate: t.dueDate })))}
          sections={[{ key: 'p1', label: 'Q4 Launch', tasks }]}
          selectedId={null}
          onOpen={onOpen}
          fit
        />
      );
      const header = screen.getByRole('rowheader', { name: 'Q4 Launch' });
      expect(header.style.width).toBe('144px');
      // Every title beside a short bar is cut to the room on its side of the chart.
      const beside = Array.from(document.querySelectorAll<HTMLElement>('[role="cell"] span.truncate.absolute'));
      expect(beside.length).toBeGreaterThan(0);
      for (const label of beside) expect(Number.parseFloat(label.style.maxWidth)).toBeLessThanOrEqual(480);
      const title = screen.getByRole('button', { name: 'Task c' });
      title.focus();
      fireEvent.click(title);
      expect(onOpen).toHaveBeenCalledWith('c');
    });
  });
});
