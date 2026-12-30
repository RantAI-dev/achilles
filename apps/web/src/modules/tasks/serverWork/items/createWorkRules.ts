// Draft state, parent filtering, and validation for the server CreateWorkDialog.
import type { NewWorkItem, WorkItemSummary } from '../../../../api/clients/work/items';
import {
  validateAcceptance,
  validateChecklistRows,
  type ChecklistRow,
} from '../../ChecklistEditor';
import { MAX_DESCRIPTION_LENGTH } from '../../workDetail/WorkDescriptionField';
import { MAX_CREATE_IMAGES } from '../../workDetail/workImages';
import {
  emptyCustomFieldsDraft,
  validateCustomFields,
  type CustomFieldsDraft,
} from './customFields';
import type { CreateDefaults, WorkListContext } from './types';

export interface CreateWorkDraft {
  title: string;
  typeKey: string;
  projectId: string;
  parentId: string;
  teamId: string;
  assigneeId: string;
  priority: string;
  startOn: string;
  dueOn: string;
  publishOn: string;
  description: string;
  acceptance: string;
  labels: string;
  checklist: ChecklistRow[];
  productIds: string[];
  custom: CustomFieldsDraft;
}

export function initialCreateDraft(
  context: WorkListContext,
  defaults: CreateDefaults | undefined,
  currentUserId: string,
): CreateWorkDraft {
  return {
    title: '',
    typeKey: defaults?.typeKey ?? 'task',
    projectId: defaults?.projectId !== undefined ? defaults.projectId : context.projectId ?? '',
    parentId: defaults?.parentId ?? '',
    teamId: defaults?.teamId !== undefined ? defaults.teamId : context.teamId ?? '',
    assigneeId: defaults?.assigneeId !== undefined ? (defaults.assigneeId ?? '') : currentUserId,
    priority: 'medium',
    startOn: '',
    dueOn: defaults?.dueOn ?? '',
    publishOn: '',
    description: '',
    acceptance: '',
    labels: '',
    checklist: [],
    productIds:
      defaults?.productIds !== undefined
        ? [...new Set(defaults.productIds)]
        : context.productId
          ? [context.productId]
          : [],
    custom: emptyCustomFieldsDraft(),
  };
}

export function parentOptions(items: readonly WorkItemSummary[], draft: CreateWorkDraft): WorkItemSummary[] {
  if (draft.typeKey === 'epic') return [];
  const byId = new Map(items.map((item) => [item.id, item]));
  const depthOf = (id: string): number => {
    let depth = 0;
    let current = byId.get(id)?.parentId ?? null;
    const seen = new Set<string>([id]);
    while (current && !seen.has(current) && depth < 10) {
      seen.add(current);
      depth += 1;
      current = byId.get(current)?.parentId ?? null;
    }
    return depth;
  };
  return items.filter((candidate) => {
    if ((candidate.projectId ?? '') !== draft.projectId) return false;
    if (candidate.typeKey === 'approval') return false;
    if (depthOf(candidate.id) >= 2) return false;
    if (
      (candidate.category === 'done' || candidate.category === 'declined') &&
      candidate.typeKey !== 'epic'
    ) {
      return false;
    }
    return true;
  });
}

export function buildCreateWorkBody(
  draft: CreateWorkDraft,
  imageBlobIds: readonly string[],
): { ok: true; body: NewWorkItem } | { ok: false; error: string } {
  const title = draft.title.trim();
  if (title.length < 1 || title.length > 160) {
    return { ok: false, error: 'Use a title of 1 to 160 characters.' };
  }
  if (draft.description.length > MAX_DESCRIPTION_LENGTH) {
    return { ok: false, error: 'Keep the description under 20,000 characters.' };
  }
  if (imageBlobIds.length > MAX_CREATE_IMAGES) {
    return { ok: false, error: `Use at most ${MAX_CREATE_IMAGES} images.` };
  }
  if (draft.typeKey === 'epic' && draft.parentId) {
    return { ok: false, error: 'An epic must stay at the top level.' };
  }
  if (draft.startOn && draft.dueOn && draft.startOn > draft.dueOn) {
    return { ok: false, error: 'Start date must be on or before the due date.' };
  }
  const labels = draft.labels
    .split(',')
    .map((label) => label.trim())
    .filter(Boolean);
  if (labels.length > 50) {
    return { ok: false, error: 'Use at most 50 labels.' };
  }
  const acceptanceError = validateAcceptance(draft.acceptance);
  if (acceptanceError) {
    return { ok: false, error: acceptanceError };
  }
  const checklistResult = validateChecklistRows(draft.checklist);
  if (!checklistResult.ok) {
    return { ok: false, error: checklistResult.error };
  }
  const checklist = checklistResult.steps;
  const customResult = validateCustomFields({}, draft.custom, draft.typeKey);
  if (!customResult.ok) {
    return { ok: false, error: customResult.error ?? 'Check the custom fields.' };
  }
  return {
    ok: true,
    body: {
      title,
      typeKey: draft.typeKey,
      projectId: draft.projectId || null,
      parentId: draft.parentId || null,
      teamId: draft.teamId || null,
      assigneeId: draft.assigneeId || null,
      priority: draft.priority,
      startOn: draft.startOn || null,
      dueOn: draft.dueOn || null,
      publishOn: draft.publishOn || null,
      description: draft.description,
      acceptance: draft.acceptance,
      labels,
      checklist,
      productIds: draft.productIds,
      featureIds: [],
      fieldValues: customResult.fieldValues,
      ...(imageBlobIds.length > 0 ? { imageBlobIds: [...imageBlobIds] } : {}),
    },
  };
}
