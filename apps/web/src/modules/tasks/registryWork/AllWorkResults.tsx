import React from 'react';
import type { TaskItem, TaskProject, TaskStatus, Team, UserProfile } from '../../../types/achilles';
import type { Grouping, QueryContext, QueryRow } from '../workQuery/contract';
import { GroupedResults } from '../workQuery/ui';
import { AllWorkBoard } from './AllWorkBoard';
import { AllWorkList } from './AllWorkList';
import { AllWorkTimeline } from './AllWorkTimeline';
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
  onMove: (id: string, status: TaskStatus) => void;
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
}) => (
  <GroupedResults rows={rows} groups={groups} context={context}>
    {(groupRows, label) => {
      const items = groupRows
        .map((row) => itemById.get(row.id))
        .filter((item): item is TaskItem => !!item);
      return (
        <section key={groupRows[0]?.id ?? label ?? 'all'} aria-label={label || 'All work'} className="space-y-2">
          {label && (
            <h2 className="flex items-baseline gap-2 text-[13px] font-semibold text-foreground">
              {label}
              <span className="text-[11px] font-normal tabular-nums text-fg-3">{items.length}</span>
            </h2>
          )}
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
            />
          )}
          {layout === 'Timeline' && (
            <AllWorkTimeline
              items={items}
              allItems={allItems}
              projects={projects}
              customTypes={customTypes}
              onOpen={onOpen}
            />
          )}
        </section>
      );
    }}
  </GroupedResults>
);
