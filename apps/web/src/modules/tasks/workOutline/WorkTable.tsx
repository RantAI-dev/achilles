import React from 'react';
import { useIsPhone } from '../../../lib/phone';
import { cn } from '../../../lib/cn';
import { PRIORITY_TEXT, PriorityIcon } from '../taskVisuals';
import { TypeCheck } from './TypeCheck';
import { OutlineStatus, TeamCell, type OutlineItem } from './WorkOutline';

export interface TableItem extends OutlineItem {
  project?: { name: string; color?: string };
}

export interface TableColumn {
  key: string;
  label: string;
  width: number;
  render: (item: TableItem) => React.ReactNode;
}

export interface WorkTableProps {
  label: string;
  items: readonly TableItem[];
  onOpen: (id: string) => void;
  /** The page already names it, so every row would repeat the same value. */
  hideProject?: boolean;
  hideTeam?: boolean;
  /** Columns the person switched on in Display. */
  columns?: readonly TableColumn[];
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (id: string, checked: boolean) => void;
}

export const priorityColumn: TableColumn = {
  key: 'priority',
  label: 'Priority',
  width: 96,
  render: ({ priority }) =>
    priority ? (
      <span className="inline-flex items-center gap-1.5">
        <PriorityIcon priority={priority} />
        {PRIORITY_TEXT[priority]}
      </span>
    ) : '–',
};

/** The title takes what the fixed columns leave, but never less than this. */
const TITLE_MIN = 260;
const WIDTH = { project: 152, team: 136, status: 132, owner: 68, due: 100 };
const FROM_MEDIUM = '@max-[700px]:hidden';
const FROM_WIDE = '@max-[980px]:hidden';

const Head: React.FC<{ children: React.ReactNode; width?: number; className?: string }> = ({ children, width, className }) => (
  <th scope="col" style={{ width }} className={cn('whitespace-nowrap px-2 py-2 text-xs font-normal text-fg-3', className)}>
    {children}
  </th>
);

const Cell: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => (
  <td className={cn('truncate px-2 py-1.5 align-middle text-[13px] text-fg-2', className)}>{children}</td>
);

const ProjectName: React.FC<{ project: TableItem['project'] }> = ({ project }) =>
  project ? (
    <span className="flex min-w-0 items-center gap-2">
      <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: project.color ?? 'var(--fg-3)' }} aria-hidden="true" />
      <span className="truncate" title={project.name}>{project.name}</span>
    </span>
  ) : (
    <span className="text-fg-3">No project</span>
  );

/** "WEB-104 · Bug · WEB-100 · 1/2": what the row is and where it sits. */
const Facts: React.FC<{ item: TableItem }> = ({ item }) => (
  <span className="block truncate text-xs text-fg-3">
    <span className="tabular-nums">{item.key}</span>
    {` · ${item.kind}`}
    {item.parentLabel && <><span aria-hidden="true"> · </span><span className="sr-only">, below </span><span className="tabular-nums">{item.parentLabel}</span></>}
    {!!item.progress?.total && <><span aria-hidden="true"> · </span><span className="tabular-nums">{`${item.progress.done}/${item.progress.total} done`}</span></>}
  </span>
);

const titleClass =
  'block max-w-full truncate rounded-sm text-left text-[13.5px] font-medium text-foreground hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer';
const dueClass = (item: TableItem) =>
  cn('whitespace-nowrap tabular-nums', item.late ? 'cal-tone-red font-medium text-[var(--ce-text)]' : item.due ? 'text-fg-2' : 'text-fg-3');

const PhoneList: React.FC<WorkTableProps> = ({ label, items, onOpen, hideProject, selectedIds, onToggleSelect }) => (
  <ul aria-label={label} className="divide-y divide-border border-y border-border">
    {items.map((item) => (
      <li key={item.id} className="group/row flex min-w-0 items-start gap-2.5 py-3">
        <span className="pt-0.5">
          <TypeCheck kind={item.kind} itemKey={item.key} selected={selectedIds?.has(item.id)} selecting={!!selectedIds?.size}
            onToggle={onToggleSelect && ((checked) => onToggleSelect(item.id, checked))} />
        </span>
        <button
          type="button"
          aria-label={item.title}
          onClick={() => onOpen(item.id)}
          className="flex min-w-0 flex-1 flex-col gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <span className="text-sm font-medium leading-snug [overflow-wrap:anywhere]">{item.title}</span>
          <span className="w-full"><Facts item={item} /></span>
          <span className="flex w-full flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-fg-2">
            <OutlineStatus item={item} />
            {item.due && <span className={dueClass(item)}>{item.due}</span>}
            {!hideProject && item.project && <span className="min-w-0 truncate">{item.project.name}</span>}
          </span>
        </button>
      </li>
    ))}
  </ul>
);

/** A flat list of work from any project, two lines a row: the title, then what it is. */
export const WorkTable: React.FC<WorkTableProps> = (props) => {
  const { label, items, onOpen, hideProject, hideTeam, columns = [], selectedIds, onToggleSelect } = props;
  if (useIsPhone()) return <PhoneList {...props} />;
  const extra = columns.reduce((sum, column) => sum + column.width, 0);
  const minWidth = TITLE_MIN + WIDTH.status + WIDTH.owner + WIDTH.due + extra + (hideProject ? 0 : WIDTH.project);
  return (
    <div className="@container min-w-0 max-w-full overflow-x-auto">
      <table
        aria-label={label}
        // Fixed widths, so the columns of one group line up with those of the next.
        className="w-full min-w-(--table-min) table-fixed border-collapse text-left @max-[700px]:min-w-0 @min-[980px]:min-w-(--table-min-wide)"
        // The team column only shows from 980px, so only then does the table need room for it.
        style={{ '--table-min': `${minWidth}px`, '--table-min-wide': `${minWidth + (hideTeam ? 0 : WIDTH.team)}px` } as React.CSSProperties}
      >
        <thead className="border-b border-border">
          <tr>
            <Head className="pl-1.5">Work item</Head>
            {!hideProject && <Head width={WIDTH.project} className={FROM_MEDIUM}>Project</Head>}
            {!hideTeam && <Head width={WIDTH.team} className={FROM_WIDE}>Team</Head>}
            <Head width={WIDTH.status}>Status</Head>
            {columns.map((column) => <Head key={column.key} width={column.width} className={FROM_MEDIUM}>{column.label}</Head>)}
            <Head width={WIDTH.owner}>Owner</Head>
            <Head width={WIDTH.due}>Due</Head>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => {
            const selected = selectedIds?.has(item.id) ?? false;
            return (
              <tr
                key={item.id}
                onClick={() => onOpen(item.id)}
                className={cn('group/row cursor-pointer border-b border-border transition-colors duration-150 hover:bg-hover', selected && 'bg-primary/5')}
              >
                <td className="py-2 pl-1.5 pr-3">
                  <span className="flex min-w-0 items-center gap-3">
                    <TypeCheck kind={item.kind} itemKey={item.key} selected={selected} selecting={!!selectedIds?.size}
                      onToggle={onToggleSelect && ((checked) => onToggleSelect(item.id, checked))} />
                    <span className="min-w-0 flex-1">
                      <button
                        type="button"
                        title={item.title}
                        onClick={(event) => {
                          event.stopPropagation();
                          onOpen(item.id);
                        }}
                        className={titleClass}
                      >
                        {item.title}
                      </button>
                      <Facts item={item} />
                    </span>
                  </span>
                </td>
                {!hideProject && <Cell className={FROM_MEDIUM}><ProjectName project={item.project} /></Cell>}
                {!hideTeam && <Cell className={FROM_WIDE}><TeamCell name={item.team} /></Cell>}
                <Cell><OutlineStatus item={item} /></Cell>
                {columns.map((column) => <Cell key={column.key} className={cn('text-xs', FROM_MEDIUM)}>{column.render(item)}</Cell>)}
                <Cell>
                  {item.person ? (
                    <span title={item.person.name}>
                      {item.person.avatar}
                      <span className="sr-only">{item.person.name}</span>
                    </span>
                  ) : (
                    <span className="text-fg-3" title="Unassigned"><span aria-hidden="true">–</span><span className="sr-only">Unassigned</span></span>
                  )}
                </Cell>
                <Cell className={dueClass(item)}>
                  {item.due ?? '–'}
                  {item.late && <span className="sr-only"> overdue</span>}
                </Cell>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};
