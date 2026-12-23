import React from 'react';
import type { WorkItemSummary } from '../../../../api/clients/work/items';
import type { WorkProject } from '../../../../api/clients/work/contexts';
import type { TeamResponse } from '../../../../api/clients/teams';
import { priorityColumn, WorkTable, type TableColumn } from '../../workOutline';
import { projectName } from './grouping';
import { toWorkRow } from './itemOutline';
import { formatDateOnly } from './labels';
import type { PersonOption } from './people';
import type { WorkRef } from './queries';
import type { ColumnPrefs } from './types';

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
  const byId = new Map(items.map((item) => [item.id, item]));
  const extra: TableColumn[] = [];
  if (columns.priority) extra.push(priorityColumn);
  if (columns.start) extra.push({ key: 'start', label: 'Start', width: 84, render: (row) => formatDateOnly(byId.get(row.id)?.startOn) });
  if (columns.labels) {
    extra.push({ key: 'labels', label: 'Labels', width: 140, render: (row) => byId.get(row.id)?.labels.join(', ') || '–' });
  }
  return (
    <WorkTable
      label={caption}
      items={items.map((item) => {
        const parent = getRef(item.parentId);
        return {
          ...toWorkRow(item, {
            teams,
            people,
            parentKey: item.parentId ? (parent?.available ? parent.key ?? parent.title : parent?.loading ? 'Loading…' : 'Unavailable item') : undefined,
          }),
          project: item.projectId
            ? { name: projectName({ projects }, item.projectId), color: projects.find((project) => project.id === item.projectId)?.color }
            : undefined,
        };
      })}
      onOpen={onOpen}
      hideProject={hideProject}
      hideTeam={hideTeam}
      columns={extra}
      selectedIds={selectedIds}
      onToggleSelect={onToggleSelect}
    />
  );
};
