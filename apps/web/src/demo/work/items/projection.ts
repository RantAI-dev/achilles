import { originChoices } from './query';
import type { Schema, WorkItem } from '../state';
import type { WorkScope } from './access';
import { activeBlockers, itemDepth } from './graph';

type Summary = Schema['WorkItemSummary'];
type Detail = WorkItem;
type ChecklistEntry = Schema['ChecklistEntry'];
type ProductContribution = Schema['ProductContribution'];
type Capabilities = Schema['WorkItemCapabilities'];

function sorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}

export function visibleProductIds(work: WorkScope, row: WorkItem): string[] {
  return sorted(row.productIds.filter((id) => work.acl.product(id)));
}

export function visibleFeatureIds(work: WorkScope, row: WorkItem): string[] {
  return sorted(
    row.featureIds.filter((id) => {
      const feature = work.state.features.get(id);
      return feature !== undefined && work.acl.product(feature.productId);
    }),
  );
}

export function productContributions(work: WorkScope, row: WorkItem): ProductContribution[] {
  const reasonsByProduct = new Map<string, string[]>();
  const add = (productId: string, reason: string): void => {
    if (!work.acl.product(productId)) return;
    const list = reasonsByProduct.get(productId) ?? [];
    if (!list.includes(reason)) list.push(reason);
    reasonsByProduct.set(productId, list);
  };

  for (const productId of row.productIds) add(productId, 'direct');
  for (const featureId of row.featureIds) {
    const feature = work.state.features.get(featureId);
    if (feature) add(feature.productId, 'feature');
  }
  if (row.projectId) {
    const links = work.state.projectLinks.get(row.projectId) ?? [];
    for (const link of links) {
      if (link.mode === 'all' || link.itemIds.includes(row.id)) add(link.productId, 'project');
    }
  }

  return [...reasonsByProduct.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([productId, reasons]) => ({ productId, reasons }));
}

export function itemLinkVisibility(work: WorkScope, row: WorkItem): {
  productIds: string[];
  featureIds: string[];
  blockedByIds: string[];
  blockingIds: string[];
  relatedIds: string[];
  duplicateOfId: string | null;
  childIds: string[];
  watcherIds: string[];
} {
  const blockedByIds = sorted(row.blockedByIds.filter((id) => work.acl.item(id)));
  const blockingIds: string[] = [];
  for (const other of work.state.items.values()) {
    if (other.blockedByIds.includes(row.id) && work.acl.item(other.id)) blockingIds.push(other.id);
  }
  const relatedIds = sorted(row.relatedIds.filter((id) => work.acl.item(id)));
  const duplicateOfId =
    row.duplicateOfId && work.state.items.has(row.duplicateOfId) && work.acl.item(row.duplicateOfId)
      ? row.duplicateOfId
      : null;
  const childIds = sorted(
    [...work.state.items.values()]
      .filter((candidate) => candidate.parentId === row.id && work.acl.item(candidate.id))
      .map((candidate) => candidate.id),
  );
  return {
    productIds: visibleProductIds(work, row),
    featureIds: visibleFeatureIds(work, row),
    blockedByIds,
    blockingIds: sorted(blockingIds),
    relatedIds,
    duplicateOfId,
    childIds,
    watcherIds: sorted(row.watcherIds),
  };
}

function childCounts(work: WorkScope, row: WorkItem): { childDoneCount: number; childTotalCount: number } {
  let childDoneCount = 0;
  let childTotalCount = 0;
  for (const candidate of work.state.items.values()) {
    if (candidate.parentId !== row.id || candidate.isArchived || !work.acl.item(candidate.id)) continue;
    childTotalCount += 1;
    if (candidate.category === 'done') childDoneCount += 1;
  }
  return { childDoneCount, childTotalCount };
}

function blockedFlags(work: WorkScope, row: WorkItem): { isBlocked: boolean; hasRestrictedBlockers: boolean } {
  const isBlocked = activeBlockers(work.state, row).length > 0;
  const hasRestrictedBlockers = row.blockedByIds.some(
    (id) => work.state.items.has(id) && !work.acl.item(id),
  );
  return { isBlocked, hasRestrictedBlockers };
}

function checklistView(work: WorkScope, row: WorkItem): ChecklistEntry[] {
  return [...row.checklist]
    .sort((a, b) => (a.position !== b.position ? a.position - b.position : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((entry) => ({
      id: entry.id,
      itemId: entry.itemId,
      position: entry.position,
      text: entry.text,
      isDone: entry.isDone,
      promotedItemId:
        (entry.promotedItemId ?? null) !== null && work.acl.item(entry.promotedItemId!) ? entry.promotedItemId! : null,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    }));
}

export function capabilitiesOf(work: WorkScope, row: WorkItem, isBlocked: boolean): Capabilities {
  const project = row.projectId ? work.state.projects.get(row.projectId) : undefined;
  const projectState = project?.state ?? 'active';
  const activeContext = !row.isArchived && projectState === 'active';
  const isAssignee = row.assigneeId === work.caller.userId;
  const guest = work.caller.role === 'guest';
  const canEditBase = activeContext && (!guest || isAssignee);
  const internalEdit = activeContext && !guest;
  const depth = itemDepth(work.state, row.id);
  let hasAnyChildren = false;
  for (const candidate of work.state.items.values()) {
    if (candidate.parentId === row.id) {
      hasAnyChildren = true;
      break;
    }
  }
  const canHaveChildren =
    internalEdit &&
    row.typeKey !== 'approval' &&
    depth <= 1 &&
    (!(row.category === 'done' || row.category === 'declined') || row.typeKey === 'epic');
  return {
    canEdit: canEditBase,
    canMove: internalEdit && (row.parentId ?? null) === null && !hasAnyChildren,
    canReparent: internalEdit && row.typeKey !== 'epic',
    canTransition: canEditBase && row.typeKey !== 'epic' && row.typeKey !== 'approval' && !isBlocked,
    canManageLinks: internalEdit,
    canComment: canEditBase,
    canPromoteChecklist: canHaveChildren,
  };
}

export function toDetail(work: WorkScope, row: WorkItem): Detail {
  const flags = blockedFlags(work, row);
  const links = itemLinkVisibility(work, row);
  const counts = childCounts(work, row);
  return {
    id: row.id,
    key: row.key,
    title: row.title,
    description: row.description,
    acceptance: row.acceptance,
    typeKey: row.typeKey,
    category: row.category,
    priority: row.priority,
    projectId: row.projectId ?? null,
    teamId: row.teamId ?? null,
    parentId: row.parentId ?? null,
    assigneeId: row.assigneeId ?? null,
    reporterId: row.reporterId,
    startOn: row.startOn ?? null,
    dueOn: row.dueOn ?? null,
    publishOn: row.publishOn ?? null,
    publishedAt: row.publishedAt ?? null,
    labels: [...row.labels],
    fieldValues: { ...row.fieldValues },
    isArchived: row.isArchived,
    isBlocked: flags.isBlocked,
    hasRestrictedBlockers: flags.hasRestrictedBlockers,
    childDoneCount: counts.childDoneCount,
    childTotalCount: counts.childTotalCount,
    productIds: links.productIds,
    featureIds: links.featureIds,
    blockedByIds: links.blockedByIds,
    blockingIds: links.blockingIds,
    relatedIds: links.relatedIds,
    duplicateOfId: links.duplicateOfId,
    childIds: links.childIds,
    watcherIds: links.watcherIds,
    checklist: checklistView(work, row),
    productContributions: productContributions(work, row),
    capabilities: capabilitiesOf(work, row, flags.isBlocked),
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function registryFacets(work: WorkScope, row: WorkItem) {
  const choice = (entry: {id: string; name: string}) => ({ value: entry.id, label: entry.name });
  return {
    products: productContributions(work, row).map(p => choice(work.state.products.get(p.productId)!)),
    features: visibleFeatureIds(work, row).map(id => choice(work.state.features.get(id)!)),
    sprints: [...work.state.sprints.values()]
      .filter(s => s.projectId === row.projectId && s.itemIds.includes(row.id))
      .sort((a, b) => a.id.localeCompare(b.id)).map(choice),
    fields: { ...row.fieldValues },
    sources: originChoices(work, row.id),
    description: row.description,
  };
}

export function toSummary(work: WorkScope, row: WorkItem, registry = false): Summary {
  const flags = blockedFlags(work, row);
  const counts = childCounts(work, row);
  return {
    ...(registry ? { facets: registryFacets(work, row) } : {}),
    id: row.id,
    key: row.key,
    title: row.title,
    typeKey: row.typeKey,
    category: row.category,
    priority: row.priority,
    projectId: row.projectId ?? null,
    teamId: row.teamId ?? null,
    parentId: row.parentId ?? null,
    assigneeId: row.assigneeId ?? null,
    reporterId: row.reporterId,
    startOn: row.startOn ?? null,
    dueOn: row.dueOn ?? null,
    publishOn: row.publishOn ?? null,
    publishedAt: row.publishedAt ?? null,
    labels: [...row.labels],
    isArchived: row.isArchived,
    isBlocked: flags.isBlocked,
    hasRestrictedBlockers: flags.hasRestrictedBlockers,
    childDoneCount: counts.childDoneCount,
    childTotalCount: counts.childTotalCount,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
