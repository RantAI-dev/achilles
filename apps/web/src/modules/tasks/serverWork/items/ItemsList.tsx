import React from 'react';
import { CornerDownRight } from 'lucide-react';
import { cn } from '../../../../lib/cn';
import { Checkbox } from '../../../../components/ui/checkbox';
import type { WorkItemSummary } from '../../../../api/clients/work/items';
import type { WorkProject } from '../../../../api/clients/work/contexts';
import type { TeamResponse } from '../../../../api/clients/teams';
import type { WorkRef } from './queries';
import type { ColumnPrefs } from './types';
import type { PersonOption } from './people';
import { personById } from './people';
import {
  BlockedLabel,
  DueDate,
  PersonChip,
  PriorityBadge,
  WorkStatusBadge,
  WorkType,
} from './ItemBits';
import { projectName, teamName } from './grouping';
import { formatDateOnly } from './labels';

export interface ItemsListProps {
  items: readonly WorkItemSummary[];
  projects: readonly WorkProject[];
  teams: readonly TeamResponse[];
  people: readonly PersonOption[];
  columns: ColumnPrefs;
  getRef: (id: string | null | undefined) => WorkRef | undefined;
  onOpen: (id: string) => void;
  caption?: string;
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (id: string, checked: boolean) => void;
  /** The page already names it, so every row would repeat the same value. */
  hideProject?: boolean;
  hideTeam?: boolean;
}

/** The title takes what the fixed columns leave, but never less than this. */
const TITLE_MIN = 220;

const HeadCell: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => (
  <th
    scope="col"
    className={cn(
      'whitespace-nowrap px-2.5 py-2 text-[11px] font-medium uppercase tracking-wide text-fg-2',
      className,
    )}
  >
    {children}
  </th>
);

const Cell: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => (
  <td className={cn('px-2.5 py-2.5 text-[13px] align-middle max-md:p-0', className)}>{children}</td>
);

function refLabel(ref: WorkRef | undefined): string {
  if (!ref) return '—';
  if (ref.available) return ref.key ?? ref.title ?? 'Work item';
  if (ref.loading) return 'Loading…';
  return 'Unavailable item';
}

/** Only what the status does not already say: a blocker, or how far the children are. */
function readiness(item: WorkItemSummary): React.ReactNode {
  if (item.isBlocked || item.hasRestrictedBlockers) {
    return (
      <BlockedLabel blocked={item.isBlocked} restricted={item.hasRestrictedBlockers} />
    );
  }
  if (item.childTotalCount > 0) {
    return (
      <span className="text-xs tabular-nums text-fg-2">
        {item.childDoneCount}/{item.childTotalCount} children
      </span>
    );
  }
  return null;
}

export const ItemsList: React.FC<ItemsListProps> = ({
  items,
  projects,
  teams,
  people,
  columns,
  getRef,
  onOpen,
  caption = 'Work items',
  selectedIds,
  onToggleSelect,
  hideProject = false,
  hideTeam = false,
}) => {
  const minWidth =
    TITLE_MIN + 80 + 76 + 124 + 144 + 104 +
    (onToggleSelect ? 40 : 0) +
    (hideProject ? 0 : 144) +
    (hideTeam ? 0 : 116) +
    (columns.priority ? 92 : 0) +
    (columns.start ? 92 : 0) +
    (columns.labels ? 140 : 0);
  // Next to an open item or Copilot the list keeps what identifies and tracks the work.
  const mediumWidth = minWidth - 76 - (hideTeam ? 0 : 116);
  return (
    <div className="@container min-w-0 max-w-full overflow-x-auto rounded-lg border border-border bg-card">
      <table
        aria-label={caption}
        // Fixed widths, so the columns of one group line up with those of the next.
        className="w-full border-collapse text-left max-md:block md:table-fixed md:min-w-(--list-min) md:@max-[980px]:min-w-(--list-min-medium) md:@max-[700px]:min-w-0"
        style={{ '--list-min': `${minWidth}px`, '--list-min-medium': `${mediumWidth}px` } as React.CSSProperties}
      >
        <thead className="border-b border-border bg-muted/30 max-md:hidden">
          <tr>
            {onToggleSelect && (
              <HeadCell className="w-10">
                <span className="sr-only">Select</span>
              </HeadCell>
            )}
            <HeadCell className="w-20">Key</HeadCell>
            <HeadCell>Title</HeadCell>
            <HeadCell className="w-[76px] md:@max-[980px]:hidden">Type</HeadCell>
            {!hideProject && <HeadCell className="w-36 md:@max-[700px]:hidden">Project</HeadCell>}
            {!hideTeam && <HeadCell className="w-[116px] md:@max-[980px]:hidden">Team</HeadCell>}
            <HeadCell className="w-[124px]">Status</HeadCell>
            {columns.priority && <HeadCell className="w-[92px] md:@max-[700px]:hidden">Priority</HeadCell>}
            <HeadCell className="w-36 md:@max-[700px]:hidden">Assignee</HeadCell>
            {columns.start && <HeadCell className="w-[92px] md:@max-[700px]:hidden">Start</HeadCell>}
            <HeadCell className="w-[104px]">Due</HeadCell>
            {columns.labels && <HeadCell className="w-[140px] md:@max-[700px]:hidden">Labels</HeadCell>}
          </tr>
        </thead>
        <tbody className="max-md:block">
          {items.map((item) => {
            const project = item.projectId
              ? projects.find((row) => row.id === item.projectId)
              : undefined;
            const parent = getRef(item.parentId);
            const assignee = personById(people, item.assigneeId);
            return (
              <tr
                key={item.id}
                className={cn(
                  'border-b border-border/70 transition-colors duration-150 last:border-b-0 hover:bg-hover',
                  // Phones: the title takes the first line, the facts wrap under it.
                  'max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-x-2.5 max-md:gap-y-1.5 max-md:px-3 max-md:py-3',
                  selectedIds?.has(item.id) && 'bg-primary/5',
                )}
              >
                {onToggleSelect && (
                  <Cell className="w-10 max-md:order-1 max-md:w-auto">
                    <Checkbox
                      checked={selectedIds?.has(item.id) ?? false}
                      onCheckedChange={(checked) => onToggleSelect(item.id, checked)}
                      aria-label={`Select ${item.key}`}
                      className="align-middle"
                    />
                  </Cell>
                )}
                <Cell className="whitespace-nowrap tabular-nums text-fg-3 max-md:order-3 max-md:text-xs">
                  {item.key}
                  {item.parentId && (
                    <span className="mt-0.5 flex max-w-[120px] max-md:hidden items-center gap-1 text-[11px]">
                      <CornerDownRight className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span className="sr-only">Parent </span>
                      <span className="truncate">{refLabel(parent)}</span>
                    </span>
                  )}
                </Cell>
                <Cell className={cn('max-md:order-2', onToggleSelect ? 'max-md:w-[calc(100%-2.25rem)]' : 'max-md:w-full')}>
                  <button
                    type="button"
                    onClick={() => onOpen(item.id)}
                    className={cn(
                      'block min-h-6 max-w-full truncate max-md:whitespace-normal max-md:leading-snug rounded-sm text-left text-[13px] font-medium outline-none cursor-pointer hover:underline focus-visible:ring-2 focus-visible:ring-ring/40',
                      item.category === 'done' || item.category === 'declined'
                        ? 'text-fg-3 line-through decoration-border'
                        : 'text-foreground',
                    )}
                  >
                    {item.title}
                  </button>
                </Cell>
                <Cell className="max-md:hidden md:@max-[980px]:hidden">
                  <WorkType typeKey={item.typeKey} />
                </Cell>
                {!hideProject && <Cell className="max-md:hidden md:@max-[700px]:hidden">
                  {item.projectId ? (
                    <span className="flex min-w-0 items-center gap-1.5 text-fg-2">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: project?.color ?? '#94a3b8' }}
                        aria-hidden="true"
                      />
                      <span className="truncate">{projectName({ projects }, item.projectId)}</span>
                    </span>
                  ) : (
                    <span className="text-fg-3">No project</span>
                  )}
                </Cell>}
                {!hideTeam && <Cell className="truncate text-fg-2 max-md:hidden md:@max-[980px]:hidden">
                  {teamName({ teams }, item.teamId)}
                </Cell>}
                <Cell className="max-md:order-4">
                  <span className="flex flex-col items-start gap-1 max-md:flex-row max-md:items-center max-md:gap-2">
                    <WorkStatusBadge typeKey={item.typeKey} category={item.category} />
                    {readiness(item)}
                  </span>
                </Cell>
                {columns.priority && (
                  <Cell className="max-md:order-5 md:@max-[700px]:hidden">
                    <PriorityBadge priority={item.priority} />
                  </Cell>
                )}
                <Cell className="max-md:order-6 max-md:ml-auto md:@max-[700px]:hidden">
                  <PersonChip person={assignee} unassigned={!item.assigneeId} />
                </Cell>
                {columns.start && (
                  <Cell className="whitespace-nowrap tabular-nums text-fg-2 max-md:hidden md:@max-[700px]:hidden">
                    {formatDateOnly(item.startOn)}
                  </Cell>
                )}
                <Cell className={cn('max-md:order-5', !item.dueOn && 'max-md:hidden')}>
                  <DueDate value={item.dueOn} category={item.category} />
                </Cell>
                {columns.labels && (
                  <Cell className="truncate text-fg-2 max-md:hidden md:@max-[700px]:hidden">
                    {item.labels.length ? item.labels.join(', ') : '—'}
                  </Cell>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};
