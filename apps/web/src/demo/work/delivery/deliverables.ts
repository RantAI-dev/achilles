import type { DeliveryContext } from './shared';

export function deliverables(d: DeliveryContext, projectId: string) {
  const rows = [...d.state.items.values()].filter(item => item.projectId === projectId
    && !item.isArchived && item.category !== 'declined' && item.typeKey !== 'epic'
    && (!item.parentId || d.state.items.get(item.parentId)?.typeKey === 'epic'));
  return { deliverableTotal: rows.length, deliverableDone: rows.filter(item => item.category === 'done').length };
}
