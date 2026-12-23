import type { WorkItemSummary } from '../../../api/clients/work/items';
import type { TasksFilter } from '../../../store/types';
import { localDay } from '../workQuery/contract';

type PersonalRow = Pick<WorkItemSummary, 'typeKey' | 'category' | 'isArchived' | 'dueOn'>;

export function inPersonalBucket(item: PersonalRow, bucket: TasksFilter, today = localDay()) {
  if (item.isArchived || item.typeKey === 'epic' || item.category === 'triage' || item.category === 'declined') return false;
  if (bucket === 'all') return true;
  if (bucket === 'completed') return item.category === 'done';
  if (item.category === 'done' || !item.dueOn) return false;
  if (bucket === 'today') return item.dueOn === today;
  return bucket === 'overdue' ? item.dueOn < today : item.dueOn > today;
}
