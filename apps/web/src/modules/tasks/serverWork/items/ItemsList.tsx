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
}

const HeadCell: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => (
  <th
    scope="col"
    className={cn(
      'whitespace-nowrap px-2.5 py-2 text-[11px] font-medium uppercase tracking-wide text-fg-3',
      className,
    )}
  >
    {children}
  </th>
);

const Cell: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => (
  <td className={cn('px-2.5 py-2.5 text-[13px] align-middle', className)}>{children}</td>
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
}) => (
  <div className="min-w-0 max-w-full overflow-x-auto rounded-lg border border-border bg-card">
    <table aria-label={caption} className="w-full min-w-[860px] border-collapse text-left">
      <thead className="border-b border-border bg-muted/30">
        <tr>
          {onToggleSelect && (
            <HeadCell className="w-10">
              <span className="sr-only">Select</span>
            </HeadCell>
          )}
          <HeadCell>Key</HeadCell>
          <HeadCell>Title</HeadCell>
          <HeadCell>Type</HeadCell>
          <HeadCell>Project</HeadCell>
          <HeadCell>Team</HeadCell>
          <HeadCell>Status</HeadCell>
          <HeadCell>Assignee</HeadCell>
          <HeadCell>Due</HeadCell>
          {columns.start && <HeadCell>Start</HeadCell>}
          {columns.priority && <HeadCell>Priority</HeadCell>}
          {columns.labels && <HeadCell>Labels</HeadCell>}
        </tr>
      </thead>
      <tbody>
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
                selectedIds?.has(item.id) && 'bg-primary/5',
              )}
            >
              {onToggleSelect && (
                <Cell className="w-10">
                  <Checkbox
                    checked={selectedIds?.has(item.id) ?? false}
                    onCheckedChange={(checked) => onToggleSelect(item.id, checked)}
                    aria-label={`Select ${item.key}`}
                  />
                </Cell>
              )}
              <Cell className="whitespace-nowrap tabular-nums text-fg-3">
                {item.key}
                {item.parentId && (
                  <span className="mt-0.5 flex max-w-[120px] items-center gap-1 text-[11px]">
                    <CornerDownRight className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span className="sr-only">Parent </span>
                    <span className="truncate">{refLabel(parent)}</span>
                  </span>
                )}
              </Cell>
              <Cell className="max-w-[280px]">
                <button
                  type="button"
                  onClick={() => onOpen(item.id)}
                  className={cn(
                    'block min-h-6 max-w-full truncate rounded-sm text-left text-[13px] font-medium outline-none cursor-pointer hover:underline focus-visible:ring-2 focus-visible:ring-ring/40',
                    item.category === 'done' || item.category === 'declined'
                      ? 'text-fg-3 line-through decoration-border'
                      : 'text-foreground',
                  )}
                >
                  {item.title}
                </button>
              </Cell>
              <Cell>
                <WorkType typeKey={item.typeKey} />
              </Cell>
              <Cell className="max-w-[160px]">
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
              </Cell>
              <Cell className="max-w-[140px] truncate text-fg-2">
                {teamName({ teams }, item.teamId)}
              </Cell>
              <Cell>
                <span className="flex flex-col items-start gap-1">
                  <WorkStatusBadge typeKey={item.typeKey} category={item.category} />
                  {readiness(item)}
                </span>
              </Cell>
              <Cell className="max-w-[170px]">
                <PersonChip person={assignee} unassigned={!item.assigneeId} />
              </Cell>
              <Cell>
                <DueDate value={item.dueOn} category={item.category} />
              </Cell>
              {columns.start && (
                <Cell className="whitespace-nowrap tabular-nums text-fg-2">
                  {item.startOn ?? '—'}
                </Cell>
              )}
              {columns.priority && (
                <Cell>
                  <PriorityBadge priority={item.priority} />
                </Cell>
              )}
              {columns.labels && (
                <Cell className="max-w-[180px] truncate text-fg-2">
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
