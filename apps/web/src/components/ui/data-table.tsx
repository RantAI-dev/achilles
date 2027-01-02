import React, { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronDown } from 'lucide-react';
import { cn } from '../../lib/cn';
import { Tooltip } from './tooltip';

export interface DataColumn<T> {
  id: string;
  /** Header text. Also the column's accessible name. */
  header: string;
  /** Fixed width in px; leave it out for the one column that takes the remaining space. */
  width?: number;
  align?: 'left' | 'right';
  /** Keep the header for screen readers only, for a column whose cells explain themselves (a checkbox). */
  hideHeader?: boolean;
  /** Show an icon in place of the header text (narrow columns); the text becomes its tooltip. */
  iconHeader?: React.ReactNode;
  /** Makes the header a sort button. Numbers sort numerically; strings by locale, with the digits
   * inside them read as numbers, so `WEB-9` comes before `WEB-10`. */
  sortValue?: (row: T) => string | number;
  /** Rows that stay at the bottom in both directions, such as tasks with no due date. */
  sortLast?: (row: T) => boolean;
  /** Breaks ties in `sortValue`, always ascending whichever way the column is sorted. */
  sortThen?: (row: T) => string | number;
  cell: (row: T) => React.ReactNode;
  className?: string;
}

export interface DataTableProps<T> {
  rows: T[];
  columns: DataColumn<T>[];
  rowKey: (row: T) => string;
  ariaLabel: string;
  onRowClick?: (row: T) => void;
  selectedKey?: string | null;
  rowClassName?: (row: T) => string | undefined;
  rowProps?: (row: T) => React.HTMLAttributes<HTMLTableRowElement> | undefined;
  empty?: React.ReactNode;
  /** Leave the header out, for a table stacked under another with the same columns. Its labels stay
   * for screen readers as plain text, out of the tab order: the visible table sorts. */
  headerless?: boolean;
  /** Called when column sorting turns on or off. */
  onSortChange?: (active: boolean) => void;
  className?: string;
  /** Rows in labelled sections under the one header. Each section folds from its own header row,
   * and sorting a column sorts inside each section. `rows` is then ignored. */
  groups?: DataGroup<T>[];
}

export interface DataGroup<T> {
  key: string;
  label: string;
  rows: T[];
  /** Starts folded, such as work already done. */
  folded?: boolean;
  /** Beside the label, such as a link to the group's own page. */
  action?: React.ReactNode;
  /** Keeps the group when it has no rows, with this line in their place. */
  emptyText?: string;
}

type Sort = { id: string; dir: 1 | -1 } | null;

const compareValues = (a: string | number, b: string | number) =>
  typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), undefined, { numeric: true });

/**
 * The one list table of the app: borderless, one-line rows of 44 px, a quiet header whose labels
 * sort on click (ascending, descending, off). Rows keep the order they were given until a column
 * is sorted, so a page's own ordering stays the default.
 */
export function DataTable<T>({ rows, columns, rowKey, ariaLabel, onRowClick, selectedKey, rowClassName, rowProps, empty, headerless, onSortChange, className, groups }: DataTableProps<T>) {
  const [sort, setSort] = useState<Sort>(null);
  // Sections the user folded or unfolded, against each section's own starting state.
  const [flipped, setFlipped] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    onSortChange?.(sort !== null);
  }, [sort, onSortChange]);

  const sections = useMemo(() => {
    const col = sort && columns.find((c) => c.id === sort.id);
    const order = (list: T[]) => {
      if (!col?.sortValue || !sort) return list;
      const { sortValue, sortLast, sortThen } = col;
      return [...list].sort((a, b) => {
        const lastA = sortLast?.(a) ?? false;
        const lastB = sortLast?.(b) ?? false;
        if (lastA !== lastB) return lastA ? 1 : -1;
        const cmp = compareValues(sortValue(a), sortValue(b)) * sort.dir;
        return cmp !== 0 || !sortThen ? cmp : compareValues(sortThen(a), sortThen(b));
      });
    };
    if (!groups) return [{ key: '', label: '', rows: order(rows), folded: false }];
    return groups.filter((g) => g.rows.length > 0 || g.emptyText).map((g) => ({ ...g, rows: order(g.rows) }));
  }, [rows, groups, columns, sort]);
  const total = groups ? sections.reduce((n, g) => n + g.rows.length, 0) : rows.length;

  const fold = (key: string) =>
    setFlipped((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const cycle = (id: string) =>
    setSort((s) => (s?.id !== id ? { id, dir: 1 } : s.dir === 1 ? { id, dir: -1 } : null));

  if (total === 0 && empty) return <div className="py-12 text-center text-[13px] text-muted-foreground">{empty}</div>;

  return (
    <table aria-label={ariaLabel} className={cn('w-full table-fixed border-separate border-spacing-0 text-left', className)}>
      <colgroup>
        {columns.map((c) => (
          <col key={c.id} style={c.width ? { width: c.width } : undefined} />
        ))}
      </colgroup>
      <thead className={headerless ? 'sr-only' : undefined}>
        <tr>
          {columns.map((c) => {
            const on = sort?.id === c.id;
            const Icon = on ? (sort.dir === 1 ? ArrowUp : ArrowDown) : ArrowUpDown;
            return (
              <th
                key={c.id}
                scope="col"
                aria-sort={on ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined}
                className={cn(
                  'sticky top-0 z-10 h-9 bg-background px-2 text-[13px] font-normal text-fg-3 shadow-[inset_0_-1px_0_var(--border)]',
                  c.align === 'right' && 'text-right'
                )}
              >
                {c.hideHeader ? (
                  <span className="sr-only">{c.header}</span>
                ) : c.sortValue && !headerless ? (
                  <button
                    type="button"
                    onClick={() => cycle(c.id)}
                    aria-label={c.iconHeader ? `Sort by ${c.header}` : undefined}
                    className={cn(
                      'group/th inline-flex items-center gap-1 rounded-sm transition-colors duration-150 hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                      on && 'text-foreground'
                    )}
                  >
                    {c.iconHeader ? (
                      <Tooltip content={c.header}>
                        <span className="inline-flex" aria-label={c.header}>
                          {c.iconHeader}
                        </span>
                      </Tooltip>
                    ) : (
                      c.header
                    )}
                    <Icon
                      className={cn(
                        'h-3 w-3 transition-opacity duration-150',
                        on ? 'opacity-100' : c.iconHeader ? 'hidden' : 'opacity-0 group-hover/th:opacity-100 group-focus-visible/th:opacity-100'
                      )}
                      aria-hidden="true"
                    />
                  </button>
                ) : (
                  c.header
                )}
              </th>
            );
          })}
        </tr>
      </thead>
      {sections.map((section) => {
        const folded = !!section.folded !== flipped.has(section.key);
        return (
      <tbody key={section.key}>
        {groups && (
          <tr>
            <th scope="rowgroup" colSpan={columns.length} className="h-10 px-1 pt-2 text-left font-normal">
              <button
                type="button"
                aria-expanded={!folded}
                onClick={() => fold(section.key)}
                className="inline-flex h-7 items-center gap-1.5 rounded-md px-1 text-[13px] font-semibold text-foreground transition-colors duration-150 hover:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <ChevronDown
                  className={cn('h-3.5 w-3.5 text-fg-3 transition-transform duration-200 motion-reduce:transition-none', folded && '-rotate-90')}
                  aria-hidden="true"
                />
                {section.label}
                <span className="text-xs font-normal tabular-nums text-fg-3">{section.rows.length}</span>
              </button>
              {section.action}
            </th>
          </tr>
        )}
        {!folded && section.rows.length === 0 && section.emptyText && (
          <tr>
            <td colSpan={columns.length} className="h-9 px-7 text-[13px] text-fg-3">{section.emptyText}</td>
          </tr>
        )}
        {!folded && section.rows.map((row) => {
          const key = rowKey(row);
          const selected = selectedKey === key;
          const extraRow = rowProps?.(row);
          return (
            <tr
              key={key}
              {...extraRow}
              onClick={onRowClick ? () => onRowClick(row) : undefined}
              aria-selected={onRowClick ? selected : undefined}
              className={cn('group/row', onRowClick && 'cursor-pointer', rowClassName?.(row), extraRow?.className)}
            >
              {columns.map((c) => (
                <td
                  key={c.id}
                  className={cn(
                    'h-11 overflow-hidden whitespace-nowrap px-2 shadow-[inset_0_-1px_0_var(--border)] transition-colors duration-100',
                    selected ? 'bg-brand-soft' : onRowClick && 'group-hover/row:bg-hover',
                    c.align === 'right' && 'text-right',
                    c.className
                  )}
                >
                  <div className={cn('flex min-w-0 items-center', c.align === 'right' && 'justify-end')}>{c.cell(row)}</div>
                </td>
              ))}
            </tr>
          );
        })}
      </tbody>
        );
      })}
    </table>
  );
}
