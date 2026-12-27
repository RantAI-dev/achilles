import React from 'react';
import { Plus, Zap } from 'lucide-react';
import { PersonAvatar } from '../../../../components/profile/PersonAvatar';
import type { TeamResponse } from '../../../../api/clients/teams';
import type { WorkProject } from '../../../../api/clients/work/contexts';
import type { WorkItemSummary } from '../../../../api/clients/work/items';
import type { TaskPriority } from '../../../../types/achilles';
import { STATUS_TONE_CLASS } from '../../taskVisuals';
import {
  buildOutline,
  outlineProgress,
  WorkOutline,
  type OutlineColumn,
  type OutlineFold,
  type OutlineItem,
  type OutlineReorder,
  type OutlineSource,
} from '../../workOutline';
import { teamVisual } from '../../workTeams/teamVisual';
import { projectName } from './grouping';
import { formatDateOnly, isOverdue, isTerminal, statusForIcon, statusLabel, todayIsoLocal, typeLabel } from './labels';
import { personById, type PersonOption } from './people';
import type { WorkRef } from './queries';
import type { ColumnPrefs, CreateDefaults } from './types';
import { useUnknownName } from '../unknownName';

export interface ItemsOutlineOptions {
  fold: OutlineFold;
  /** A filter is on: branches stay open so every match shows. */
  filtered: boolean;
  /** Everything loaded, so a match can show the epic it belongs to. */
  pool: readonly WorkItemSummary[];
  onAdd?: (defaults?: CreateDefaults) => void;
  /** More pages wait on the server, so a total would be wrong. */
  partial?: boolean;
}

export interface ItemsOutlineProps extends ItemsOutlineOptions {
  items: readonly WorkItemSummary[];
  label?: string;
  /** One of several groups: it shows its own rows only, without the page's footer. */
  grouped?: boolean;
  projects: readonly WorkProject[];
  hideProject?: boolean;
  hideTeam?: boolean;
  teams: readonly TeamResponse[];
  people: readonly PersonOption[];
  columns: ColumnPrefs;
  getRef: (id: string | null | undefined) => WorkRef | undefined;
  onOpen: (id: string) => void;
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (id: string, checked: boolean) => void;
  reorder?: OutlineReorder;
}

const PRIORITIES: readonly string[] = ['urgent', 'high', 'medium', 'low'];

export function outlineSource(item: WorkItemSummary): OutlineSource {
  return { id: item.id, parentId: item.parentId, isEpic: item.typeKey === 'epic', done: item.category === 'done' };
}

function dueLabel(value: string): string {
  return value === todayIsoLocal() ? 'Today' : formatDateOnly(value);
}

export interface WorkRowLookups {
  projects: readonly WorkProject[];
  teams: readonly TeamResponse[];
  people: readonly PersonOption[];
  /** Key of the parent, where the row itself has to name it. */
  parentKey?: string;
  /** What to write for an assignee the directory does not resolve. */
  unknownName: string;
}

/** One server item as every work list draws it. */
export function toWorkRow(item: WorkItemSummary, { projects, teams, people, parentKey, unknownName }: WorkRowLookups): OutlineItem {
  const source = outlineSource(item);
  const person = personById(people, item.assigneeId);
  const open = !isTerminal(item.category);
  const team = teams.find((row) => row.id === item.teamId);
  return {
    ...source,
    key: item.key,
    title: item.title,
    kind: typeLabel(item.typeKey),
    team: team?.name,
    teamTone: team && teamVisual(team.name, team).tone,
    project: item.projectId
      ? { name: projectName({ projects }, item.projectId), color: projects.find((project) => project.id === item.projectId)?.color }
      : undefined,
    status: { label: statusLabel(item.typeKey, item.category), tone: STATUS_TONE_CLASS[statusForIcon(item.category)] },
    blockedReason: !open || source.isEpic ? undefined
      : item.isBlocked ? 'Waiting on other work'
        : item.hasRestrictedBlockers ? 'Waiting on work you cannot see' : undefined,
    priority: PRIORITIES.includes(item.priority) ? (item.priority as TaskPriority) : undefined,
    person: person
      ? { name: person.name, avatar: <PersonAvatar userId={person.id} name={person.name} size="xs" /> }
      : item.assigneeId
        ? { name: unknownName, avatar: <span aria-hidden="true" className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-muted text-[10px] text-fg-3">?</span> }
        : undefined,
    due: item.dueOn ? dueLabel(item.dueOn) : undefined,
    late: isOverdue(item.dueOn, item.category),
    progress: { done: item.childDoneCount, total: item.childTotalCount },
    parentLabel: parentKey,
    canAddChild: item.typeKey !== 'approval' && (source.isEpic || open),
  };
}

export const ItemsOutline: React.FC<ItemsOutlineProps> = ({
  items,
  label = 'Work items',
  grouped = false,
  projects,
  hideProject = false,
  hideTeam = false,
  pool: loaded,
  partial = false,
  filtered,
  fold,
  onAdd,
  teams,
  people,
  columns,
  getRef,
  onOpen,
  selectedIds,
  onToggleSelect,
  reorder,
}) => {
  const unknownName = useUnknownName();
  const pool = grouped ? items : loaded;
  const byId = new Map(pool.map((item) => [item.id, item]));
  const toRow = (item: WorkItemSummary) => {
    if (!item.parentId || byId.has(item.parentId)) return toWorkRow(item, { projects, teams, people, unknownName });
    // Under an unseen parent the depth is unknown, so the row cannot say whether a child still fits.
    return { ...toWorkRow(item, { projects, teams, people, unknownName, parentKey: getRef(item.parentId)?.key }), canAddChild: false };
  };
  const nodes = buildOutline(items.map(toRow), pool.map(toRow));
  const progress = outlineProgress(pool.filter((item) => item.category !== 'declined').map(outlineSource));
  const extra: OutlineColumn[] = [];
  if (columns.start) extra.push({ key: 'start', label: 'Start', width: 64, render: (row) => formatDateOnly(byId.get(row.id)?.startOn) });
  if (columns.labels) {
    extra.push({ key: 'labels', label: 'Labels', width: 128, render: (row) => byId.get(row.id)?.labels.join(', ') || '–' });
  }
  const link =
    'inline-flex min-h-9 items-center gap-1.5 rounded-md px-1.5 text-[13px] font-medium text-(--link) hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer max-md:min-h-11';
  return (
    <div className="min-w-0">
      <WorkOutline
        label={label}
        nodes={nodes}
        fold={filtered ? { ...fold, isFolded: () => false } : fold}
        onOpen={onOpen}
        onAddChild={onAdd && ((row) => {
          const item = byId.get(row.id);
          fold.setFolded(row.id, false);
          onAdd({ parentId: row.id, projectId: item?.projectId ?? undefined, teamId: item?.teamId ?? undefined });
        })}
        selectedIds={selectedIds}
        onToggleSelect={onToggleSelect}
        reorder={reorder}
        showProject={!hideProject}
        hideTeam={hideTeam}
        hidePriority={!columns.priority}
        columns={extra}
      />
      {!grouped && <div className="mt-2 flex flex-wrap items-center gap-x-3">
        {onAdd && (
          <>
            <button type="button" className={link} onClick={() => onAdd()}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Add work
            </button>
            <button type="button" className={link} onClick={() => onAdd({ typeKey: 'epic' })}>
              <Zap className="h-3.5 w-3.5" aria-hidden="true" />
              New epic
            </button>
          </>
        )}
        {!filtered && !partial && (
          <span className="ml-auto text-xs tabular-nums text-fg-2" title="Finished deliverables. Subtasks count under their item.">
            {`${progress.done}/${progress.total}`}
            <span className="sr-only"> deliverables done</span>
          </span>
        )}
      </div>}
    </div>
  );
};
