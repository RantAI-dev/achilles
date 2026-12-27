import type {
  BacklinkQuery,
  BacklinkRow,
  CaptureInput,
} from '../../../api/clients/work/resources';
import type { WorkProject } from '../../../api/clients/work/contexts';
import type { WorkItemSummary } from '../../../api/clients/work/items';
import type { ResourceRef } from '../connectedWork/types';
import type {
  WorkBacklinkRow,
  WorkLinkCandidate,
  WorkProjectOption,
  WorkSource,
  WorkTaskDraft,
} from './types';

/** Always send every ResourceRef field; partType/partId stay paired or null (C06). */
export function normalizeResourceRef(ref: ResourceRef): ResourceRef {
  const hasPart = Boolean(ref.partType && ref.partId);
  return {
    sourceModule: ref.sourceModule,
    resourceType: ref.resourceType,
    resourceId: ref.resourceId,
    partType: hasPart ? ref.partType ?? null : null,
    partId: hasPart ? ref.partId ?? null : null,
    revisionId: ref.revisionId ?? null,
  };
}

/**
 * The capture body carries only the explicit draft fields and the source reference. Message text,
 * meeting notes and transcripts are never copied into Work.
 */
export function captureInputForSource(
  captureId: string,
  source: WorkSource,
  draft: WorkTaskDraft,
): CaptureInput {
  return {
    captureId,
    source: normalizeResourceRef(source.ref),
    targetKind: 'work_item',
    draft: {
      title: draft.title.trim(),
      typeKey: 'task',
      projectId: draft.projectId ?? null,
      teamId: null,
      parentId: null,
      assigneeId: draft.assigneeId || null,
      priority: draft.priority,
      startOn: null,
      dueOn: draft.dueDate && draft.dueDate !== '' ? draft.dueDate : null,
      productIds: [],
      featureIds: [],
      fieldValues: {},
    },
  };
}

/** Part-scoped backlink query: a message or action item asks only for its own part. */
export function backlinkQueryForSource(ref: ResourceRef): BacklinkQuery {
  const normalized = normalizeResourceRef(ref);
  const query: BacklinkQuery = {
    sourceModule: normalized.sourceModule,
    resourceType: normalized.resourceType,
    resourceId: normalized.resourceId,
  };
  if (normalized.partType && normalized.partId) {
    query.partType = normalized.partType;
    query.partId = normalized.partId;
  }
  return query;
}

/** The server already filters hidden targets and links; map only the rows it returned. */
export function backlinkRowsFromApi(rows: readonly BacklinkRow[]): WorkBacklinkRow[] {
  return rows.map((row) => ({
    item: { id: row.itemId, key: row.itemKey || undefined, title: row.title },
    relation: row.relation === 'origin' ? 'origin' : 'reference',
    linkId: row.relation === 'reference' ? row.linkId : undefined,
    canUnlink: row.relation === 'reference' && row.hasDetachAccess,
  }));
}

export function projectOptionsFromApi(rows: readonly WorkProject[]): WorkProjectOption[] {
  return rows
    .filter((row) => row.state !== 'archived')
    .map((row) => ({ id: row.id, name: row.name, key: row.key, visibility: row.visibility }));
}

export function linkCandidatesFromApi(
  items: readonly WorkItemSummary[],
  projects: readonly WorkProjectOption[],
  linkedItemIds: ReadonlySet<string>,
): WorkLinkCandidate[] {
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  return items
    .filter((item) => !linkedItemIds.has(item.id))
    .map((item) => ({
      id: item.id,
      key: item.key,
      title: item.title,
      projectLabel: item.projectId
        ? projectNames.get(item.projectId) ?? 'Project work'
        : 'No project',
      stateLabel: item.category === 'done' ? 'Done' : 'Open',
    }));
}
