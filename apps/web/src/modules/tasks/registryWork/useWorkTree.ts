import { useMemo } from 'react';
import type { TaskItem, TaskProject } from '../../../types/achilles';
import { buildOutline, foldableItems, useOutlineFold, type OutlineFold, type OutlineSource } from '../workOutline';
import { isTaskArchived, parentOf } from './workRules';

export interface WorkTree {
  fold: OutlineFold;
  /** Rows with work below them, for the switch that opens or closes them all. */
  foldable: OutlineSource[];
  /** Work that may appear as the parent of a match; archived work only when the filter lets it in. */
  pool: TaskItem[];
  canAddChild: (task: TaskItem) => boolean;
}

export function useWorkTree(
  items: TaskItem[],
  shown: TaskItem[],
  projects: TaskProject[],
  hideArchived: boolean,
  viewerId: string,
  canEdit: (task: TaskItem) => boolean,
): WorkTree {
  const fold = useOutlineFold(`all-work|${viewerId}`);
  const pool = useMemo(
    () => (hideArchived ? items.filter((task) => !isTaskArchived(task, projects)) : items),
    [items, hideArchived, projects],
  );
  const foldable = useMemo(
    () => foldableItems(buildOutline(shown.map((task) => ({
      id: task.id,
      parentId: parentOf(task, shown)?.id,
      isEpic: task.issueType === 'epic',
      done: task.completed || task.status === 'done',
    })))),
    [shown],
  );
  const canAddChild = (task: TaskItem) =>
    task.workType !== 'Approval' && (task.issueType === 'epic' || !task.completed) &&
    !isTaskArchived(task, projects) && canEdit(task);
  return { fold, foldable, pool, canAddChild };
}
