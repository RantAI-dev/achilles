import { jsonResponse } from '../../http';
import type { WorkItem } from '../state';
import { missing, type WorkScope } from './access';
import type { ReceiptRecord } from './extras';
import { toDetail } from './projection';

export function replayItem(work: WorkScope, record: ReceiptRecord, status = record.status): Response {
  const saved = JSON.parse(record.bodyJson) as WorkItem;
  const row = work.state.items.get(saved.id);
  if (!row || !work.acl.item(saved.id) || row.projectId !== saved.projectId) return missing(work.ctx.requestId);
  const live = toDetail(work, row);
  saved.capabilities = live.capabilities;
  saved.hasRestrictedBlockers = live.hasRestrictedBlockers;
  if (saved.parentId !== live.parentId) saved.parentId = null;
  if (saved.duplicateOfId !== live.duplicateOfId) saved.duplicateOfId = null;
  for (const key of ['productIds', 'featureIds', 'childIds', 'relatedIds', 'blockingIds', 'blockedByIds', 'watcherIds'] as const) {
    saved[key] = saved[key].filter(id => live[key].includes(id));
  }
  saved.productContributions = saved.productContributions.filter(entry => {
    const current = live.productContributions.find(c => c.productId === entry.productId);
    entry.reasons = entry.reasons.filter(reason => current?.reasons.includes(reason));
    return entry.reasons.length > 0;
  });
  for (const entry of saved.checklist) {
    if (entry.promotedItemId && !live.childIds.includes(entry.promotedItemId)) entry.promotedItemId = null;
  }
  return jsonResponse(saved, status, work.ctx.requestId);
}
