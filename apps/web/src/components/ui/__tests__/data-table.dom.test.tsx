import { describe, expect, it, mock } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DataTable, type DataColumn } from '../data-table';

type Row = { id: string; name: string; size: number };
const rows: Row[] = [
  { id: 'b', name: 'Beta', size: 20 },
  { id: 'a', name: 'Alpha', size: 300 },
  { id: 'c', name: 'Gamma', size: 4 },
];
const columns: DataColumn<Row>[] = [
  { id: 'name', header: 'Name', sortValue: (r) => r.name, cell: (r) => r.name },
  { id: 'size', header: 'Size', sortValue: (r) => r.size, cell: (r) => String(r.size), align: 'right' },
  { id: 'pick', header: 'Pick', hideHeader: true, cell: () => 'x' },
];
const names = () => within(screen.getAllByRole('rowgroup')[1]).getAllByRole('row').map((r) => r.firstElementChild?.textContent);

describe('DataTable', () => {
  it('keeps the given order, then sorts ascending, descending and off on header clicks', async () => {
    const user = userEvent.setup();
    render(<DataTable ariaLabel="Things" rows={rows} columns={columns} rowKey={(r) => r.id} />);
    expect(names()).toEqual(['Beta', 'Alpha', 'Gamma']);

    const size = screen.getByRole('button', { name: /Size/ });
    await user.click(size);
    expect(names()).toEqual(['Gamma', 'Beta', 'Alpha']);
    expect(screen.getByRole('columnheader', { name: /Size/ }).getAttribute('aria-sort')).toBe('ascending');

    await user.click(size);
    expect(names()).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(screen.getByRole('columnheader', { name: /Size/ }).getAttribute('aria-sort')).toBe('descending');

    await user.click(size);
    expect(names()).toEqual(['Beta', 'Alpha', 'Gamma']);
    expect(screen.getByRole('columnheader', { name: /Size/ }).getAttribute('aria-sort')).toBeNull();
  });

  it('opens a row on click, marks the selected one and keeps a hidden header for screen readers', async () => {
    const user = userEvent.setup();
    const onRowClick = mock((_: Row) => {});
    render(<DataTable ariaLabel="Things" rows={rows} columns={columns} rowKey={(r) => r.id} selectedKey="a" onRowClick={onRowClick} />);

    await user.click(screen.getByText('Gamma'));
    expect(onRowClick).toHaveBeenCalledWith(rows[2]);
    expect(screen.getByText('Alpha').closest('tr')?.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('columnheader', { name: 'Pick' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Pick' }));
  });

  it('reads digits inside strings as numbers, keeps sortLast rows last both ways and breaks ties with sortThen', async () => {
    type Item = { id: string; key: string; day: string; rank: number };
    const items: Item[] = [
      { id: '1', key: 'WEB-10', day: '2026-12-12', rank: 2 },
      { id: '2', key: 'WEB-9', day: '', rank: 0 },
      { id: '3', key: 'WEB-2', day: '2026-12-11', rank: 1 },
      { id: '4', key: 'WEB-100', day: '2026-12-12', rank: 0 },
    ];
    const cols: DataColumn<Item>[] = [
      { id: 'key', header: 'Key', sortValue: (r) => r.key, cell: (r) => r.key },
      { id: 'day', header: 'Day', sortValue: (r) => r.day, sortLast: (r) => !r.day, sortThen: (r) => r.rank, cell: (r) => r.day },
    ];
    const user = userEvent.setup();
    render(<DataTable ariaLabel="Items" rows={items} columns={cols} rowKey={(r) => r.id} />);

    const key = screen.getByRole('button', { name: /Key/ });
    await user.click(key);
    expect(names()).toEqual(['WEB-2', 'WEB-9', 'WEB-10', 'WEB-100']);
    await user.click(key);
    expect(names()).toEqual(['WEB-100', 'WEB-10', 'WEB-9', 'WEB-2']);
    await user.click(key);

    const day = screen.getByRole('button', { name: /Day/ });
    await user.click(day);
    expect(names()).toEqual(['WEB-2', 'WEB-100', 'WEB-10', 'WEB-9']);
    await user.click(day);
    expect(names()).toEqual(['WEB-100', 'WEB-10', 'WEB-2', 'WEB-9']);
  });

  it('keeps the labels of a headerless table for screen readers but out of the tab order', () => {
    render(<DataTable ariaLabel="Things" rows={rows} columns={columns} rowKey={(r) => r.id} headerless />);
    expect(screen.getByRole('columnheader', { name: 'Name' })).toBeTruthy();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('shows the empty message when there are no rows', () => {
    render(<DataTable ariaLabel="Things" rows={[]} columns={columns} rowKey={(r) => r.id} empty="Nothing here" />);
    expect(screen.getByText('Nothing here')).toBeTruthy();
    expectAbsent(screen.queryByRole('table'));
  });

  it('shows sections under one header, folds them from their row and sorts inside each', async () => {
    const user = userEvent.setup();
    render(
      <DataTable
        ariaLabel="Things"
        rows={[]}
        columns={columns}
        rowKey={(r) => r.id}
        groups={[
          { key: 'big', label: 'Big', rows: [rows[1], rows[0]] },
          { key: 'none', label: 'Empty', rows: [] },
          { key: 'small', label: 'Small', rows: [rows[2]], folded: true },
        ]}
      />
    );
    const cells = () => screen.getAllByRole('cell').filter((c) => c.textContent !== 'x').map((c) => c.textContent).filter((t) => !/^\d+$/.test(t ?? ''));
    expect(cells()).toEqual(['Alpha', 'Beta']);
    expectAbsent(screen.queryByRole('button', { name: /Empty/ }));

    const small = screen.getByRole('button', { name: /Small/ });
    expect(small.getAttribute('aria-expanded')).toBe('false');
    await user.click(small);
    expect(small.getAttribute('aria-expanded')).toBe('true');
    expect(cells()).toEqual(['Alpha', 'Beta', 'Gamma']);

    await user.click(screen.getByRole('button', { name: /^Name/ }));
    expect(cells()).toEqual(['Alpha', 'Beta', 'Gamma']);
    await user.click(screen.getByRole('button', { name: /^Name/ }));
    expect(cells()).toEqual(['Beta', 'Alpha', 'Gamma']);
  });
});
