import { describe, expect, it, mock } from 'bun:test';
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
    expect(screen.queryByRole('button', { name: 'Pick' })).toBeNull();
  });

  it('shows the empty message when there are no rows', () => {
    render(<DataTable ariaLabel="Things" rows={[]} columns={columns} rowKey={(r) => r.id} empty="Nothing here" />);
    expect(screen.getByText('Nothing here')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });
});
