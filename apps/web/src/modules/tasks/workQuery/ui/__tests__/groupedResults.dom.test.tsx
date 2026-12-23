import { expectAbsent } from '../../../../../test/expectAbsent';
import { describe, expect, it } from 'bun:test';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { Grouping, QueryRow } from '../../contract';
import { GroupedResults } from '../GroupedResults';
import { testContext } from './harness';

const rows: QueryRow[] = [
  {
    id: 'a',
    values: { team: 'tm1', project: 'pr1', status: 'done', points: 5, label: ['web', 'ui'] },
  },
  {
    id: 'b',
    values: { team: 'tm1', project: 'pr1', status: 'todo', points: 2, label: ['web'] },
  },
  {
    id: 'c',
    values: { team: null, project: null, status: 'todo', label: [] },
  },
];

const teamGroups: Grouping[] = [{ field: 'team', direction: 'asc', bucket: 'value' }];
const projectGroups: Grouping[] = [{ field: 'project', direction: 'asc', bucket: 'value' }];
const nestedGroups: Grouping[] = [
  { field: 'team', direction: 'asc', bucket: 'value' },
  { field: 'label', direction: 'asc', bucket: 'value' },
];

function renderGrouped(groups: Grouping[], data: QueryRow[] = rows) {
  const calls: { ids: string[]; label?: string }[] = [];
  const view = render(
    <GroupedResults rows={data} groups={groups} context={testContext}>
      {(leafRows, label) => {
        calls.push({ ids: leafRows.map((row) => row.id), label });
        return (
          <div data-testid={label ? `leaf-${label}` : 'leaf-all'}>
            {leafRows.map((row) => row.id).join(',')}
          </div>
        );
      }}
    </GroupedResults>,
  );
  return { calls, ...view };
}

describe('GroupedResults', () => {
  it('calls children once with the original rows when there are no groups', () => {
    const { calls } = renderGrouped([]);
    expect(calls).toEqual([{ ids: ['a', 'b', 'c'], label: undefined }]);
    expect(screen.getByTestId('leaf-all').textContent).toBe('a,b,c');
    expectAbsent(screen.queryByRole('button', { name: 'Collapse all' }));
  });

  it('renders deduplicated counts, progress and points and toggles each group', () => {
    renderGrouped(teamGroups);
    const growth = screen.getByRole('region', { name: 'Growth team' });
    const none = screen.getByRole('region', { name: 'No team' });
    expect(within(growth).getByText('2 items')).toBeTruthy();
    expect(within(growth).getByText('1 of 2 done')).toBeTruthy();
    expect(within(growth).getByText('7 points')).toBeTruthy();
    const progress = within(growth).getByRole('progressbar', { name: 'Growth team progress' });
    expect(progress.getAttribute('aria-valuenow')).toBe('1');
    expect(progress.getAttribute('aria-valuemax')).toBe('2');
    expect(within(none).getByText('1 item')).toBeTruthy();
    expect(within(none).getByText('0 of 1 done')).toBeTruthy();
    expectAbsent(within(none).queryByText(/points/));

    expect(screen.getByTestId('leaf-Growth team').textContent).toBe('a,b');
    const collapse = within(growth).getByRole('button', { name: 'Collapse Growth team' });
    expect(collapse.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(collapse);
    expect(within(growth).getByRole('button', { name: 'Expand Growth team' }).getAttribute('aria-expanded')).toBe('false');
    expectAbsent(screen.queryByTestId('leaf-Growth team'));
    expect(screen.getByTestId('leaf-No team').textContent).toBe('c');
    fireEvent.click(within(growth).getByRole('button', { name: 'Expand Growth team' }));
    expect(screen.getByTestId('leaf-Growth team').textContent).toBe('a,b');

    fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }));
    expectAbsent(screen.queryByTestId('leaf-Growth team'));
    expectAbsent(screen.queryByTestId('leaf-No team'));
    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }));
    expect(screen.getByTestId('leaf-Growth team')).toBeTruthy();
    expect(screen.getByTestId('leaf-No team')).toBeTruthy();
  });

  it('remembers collapse state within a grouping and resets it when grouping changes', () => {
    const { rerender, calls } = renderGrouped(teamGroups);
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Growth team' }));
    expectAbsent(screen.queryByTestId('leaf-Growth team'));

    rerender(
      <GroupedResults rows={[...rows]} groups={teamGroups} context={testContext}>
        {(leafRows, label) => {
          calls.push({ ids: leafRows.map((row) => row.id), label });
          return <div data-testid={label ? `leaf-${label}` : 'leaf-all'}>{leafRows.map((row) => row.id).join(',')}</div>;
        }}
      </GroupedResults>,
    );
    expectAbsent(screen.queryByTestId('leaf-Growth team'));
    expect(screen.getByTestId('leaf-No team')).toBeTruthy();

    rerender(
      <GroupedResults rows={[...rows]} groups={projectGroups} context={testContext}>
        {(leafRows, label) => (
          <div data-testid={label ? `leaf-${label}` : 'leaf-all'}>{leafRows.map((row) => row.id).join(',')}</div>
        )}
      </GroupedResults>,
    );
    expect(screen.getByTestId('leaf-Q4 Launch').textContent).toBe('a,b');
    expect(screen.getByTestId('leaf-No project').textContent).toBe('c');
  });

  it('renders nested group regions and unmounts hidden child boards when collapsed', () => {
    const { calls } = renderGrouped(nestedGroups);
    const growth = screen.getByRole('region', { name: 'Growth team' });
    expect(screen.getByRole('region', { name: 'web' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'ui' })).toBeTruthy();
    expect(screen.getByTestId('leaf-web').textContent).toBe('a,b');
    expect(screen.getByTestId('leaf-ui').textContent).toBe('a');
    expect(screen.getByTestId('leaf-No label').textContent).toBe('c');
    expectAbsent(screen.queryByTestId('leaf-Growth team'));
    expect(calls.some((call) => call.label === 'Growth team')).toBe(false);
    expect(within(growth).getByRole('region', { name: 'web' })).toBeTruthy();

    fireEvent.click(within(growth).getByRole('button', { name: 'Collapse Growth team' }));
    expectAbsent(screen.queryByTestId('leaf-web'));
    expectAbsent(screen.queryByTestId('leaf-ui'));
    expectAbsent(screen.queryByRole('region', { name: 'web' }));
    expect(screen.getByTestId('leaf-No label')).toBeTruthy();
  });
});
