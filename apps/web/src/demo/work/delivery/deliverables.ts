import type { DeliveryContext } from './shared';

export function deliverables(d: DeliveryContext, projectId: string) {
  const all = [...d.state.items.values()];
  const childrenByParent = new Map<string, typeof all>();
  for (const item of all) {
    if (!item.parentId || item.isArchived) continue;
    const list = childrenByParent.get(item.parentId);
    if (list) list.push(item);
    else childrenByParent.set(item.parentId, [item]);
  }
  const hasOpenSubtask = (rootId: string): boolean => {
    const seen = new Set<string>([rootId]);
    const queue = [...(childrenByParent.get(rootId) ?? [])];
    while (queue.length > 0) {
      const child = queue.shift()!;
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      if (child.category !== 'done' && child.category !== 'declined') return true;
      for (const next of childrenByParent.get(child.id) ?? []) {
        if (!seen.has(next.id)) queue.push(next);
      }
    }
    return false;
  };
  const rows = all.filter(item => item.projectId === projectId
    && !item.isArchived && item.category !== 'declined' && item.typeKey !== 'epic'
    && (!item.parentId || d.state.items.get(item.parentId)?.typeKey === 'epic'));
  return {
    deliverableTotal: rows.length,
    deliverableDone: rows.filter(item => item.category === 'done' && !hasOpenSubtask(item.id)).length,
  };
}
