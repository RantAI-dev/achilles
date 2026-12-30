import type { WorkItemSummary } from '../../../../api/clients/work/items';
import type { WorkProduct, WorkProject } from '../../../../api/clients/work/contexts';
import type { TeamResponse } from '../../../../api/clients/teams';
import type { WorkGroup } from './types';
import { personName, type PersonOption } from './people';

export interface GroupLookups {
  projects: readonly WorkProject[];
  products: readonly WorkProduct[];
  teams: readonly TeamResponse[];
  people: readonly PersonOption[];
  /** What to write for an id `people` lacks, such as the text while the directory loads. */
  unknownName?: string;
}

export interface WorkGroupRows {
  key: string;
  label: string;
  items: WorkItemSummary[];
}

export function projectName(lookups: Pick<GroupLookups, 'projects'>, projectId: string | null | undefined): string {
  if (!projectId) return 'No project';
  return lookups.projects.find((project) => project.id === projectId)?.name ?? 'Project';
}

export function productName(lookups: Pick<GroupLookups, 'products'>, productId: string): string {
  return lookups.products.find((product) => product.id === productId)?.name ?? 'Product';
}

export function teamName(lookups: Pick<GroupLookups, 'teams'>, teamId: string | null | undefined): string {
  if (!teamId) return 'No team';
  return lookups.teams.find((team) => team.id === teamId)?.name ?? 'Team';
}

export function groupLabel(
  item: WorkItemSummary,
  group: Exclude<WorkGroup, ''>,
  lookups: GroupLookups,
): string {
  switch (group) {
    case 'Project':
      return projectName(lookups, item.projectId);
    case 'Team':
      return teamName(lookups, item.teamId);
    case 'Assignee':
      return personName(lookups.people, item.assigneeId, lookups.unknownName);
    case 'Type':
      return item.typeKey;
    case 'Status':
      return item.category;
  }
}

export function groupSummaries(
  items: readonly WorkItemSummary[],
  group: WorkGroup,
  lookups: GroupLookups,
): WorkGroupRows[] {
  if (!group) return [{ key: '', label: '', items: [...items] }];
  const groups = new Map<string, WorkItemSummary[]>();
  for (const item of items) {
    const label = groupLabel(item, group, lookups);
    const rows = groups.get(label);
    if (rows) rows.push(item);
    else groups.set(label, [item]);
  }
  return [...groups.entries()].map(([label, rows]) => ({
    key: label,
    label,
    items: rows,
  }));
}
