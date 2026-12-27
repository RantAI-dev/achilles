import React from 'react';
import type { TaskItem, TaskProject, TaskStatus, Team, UserProfile } from '../../../types/achilles';
import type { Grouping, QueryContext, QueryRow } from '../workQuery/contract';
import { GroupedResults } from '../workQuery/ui';
import { AllWorkBoard } from './AllWorkBoard';
import { AllWorkList } from './AllWorkList';
import { AllWorkTimeline } from './AllWorkTimeline';
import type { OutlineFold, OutlineReorder } from '../workOutline';
import type { ColumnPrefs, CustomWorkType, Layout } from './types';

export interface AllWorkResultsProps {
  rows: QueryRow[];
  groups: Grouping[];
  context: QueryContext;
  itemById: Map<string, TaskItem>;
  allItems: TaskItem[];
  projects: TaskProject[];
  teams: Team[];
  getUser: (id: string) => UserProfile;
  columns: ColumnPrefs;
  customTypes: CustomWorkType[];
  selectedIds: Set<string>;
  layout: Layout;
  onToggleSelect: (id: string, checked: boolean) => void;
  onOpen: (id: string) => void;
  onMove: (id: string, status: TaskStatus) => boolean;
  fold: OutlineFold;
  filtered: boolean;
  /** The page is focused on one project. */
  inProject: boolean;
  /** Work that may appear as the parent of a match. */
  pool: TaskItem[];
  canAddChild: (task: TaskItem) => boolean;
  onAddChild: (task: TaskItem) => void;
  reorder?: OutlineReorder;
}

export const AllWorkResults: React.FC<AllWorkResultsProps> = ({
  rows,
  groups,
  context,
  itemById,
  allItems,
  projects,
  teams,
  getUser,
  columns,
  customTypes,
  selectedIds,
  layout,
  onToggleSelect,
  onOpen,
  onMove,
  fold,
  filtered,
  inProject,
  pool,
  canAddChild,
  onAddChild,
  reorder,
}) => {
  const itemsOf = (some: QueryRow[]) =>
    some.map((row) => itemById.get(row.id)).filter((item): item is TaskItem => !!item);
  const shown = itemsOf(rows);
  return (
  <GroupedResults rows={rows} groups={groups} context={context}>
    {(groupRows, label) => {
      const items = itemsOf(groupRows);
      return (
        <div className="space-y-2">
          {layout === 'List' && (
            <AllWorkList
              items={items}
              allItems={allItems}
              projects={projects}
              teams={teams}
              getUser={getUser}
              columns={columns}
              customTypes={customTypes}
              selectedIds={selectedIds}
              onToggleSelect={onToggleSelect}
              onOpen={onOpen}
              caption={label || 'Work items'}
              fold={fold}
              filtered={filtered}
              hideProject={inProject || groups.some((group) => group.field === 'project')}
              hideTeam={groups.some((group) => group.field === 'team')}
              pool={groups.length > 0 ? items : pool}
              canAddChild={canAddChild}
              onAddChild={onAddChild}
              reorder={reorder}
            />
          )}
          {layout === 'Board' && (
            <AllWorkBoard
              items={items}
              allItems={allItems}
              projects={projects}
              getUser={getUser}
              customTypes={customTypes}
              selectedIds={selectedIds}
              onToggleSelect={onToggleSelect}
              onOpen={onOpen}
              onMove={onMove}
              reorder={reorder}
              compact={groups.length > 0}
            />
          )}
          {layout === 'Timeline' && (
            <AllWorkTimeline
              items={items}
              allItems={allItems}
              projects={projects}
              customTypes={customTypes}
              onOpen={onOpen}
              scaleItems={shown}
            />
          )}
        </div>
      );
    }}
  </GroupedResults>
  );
};
