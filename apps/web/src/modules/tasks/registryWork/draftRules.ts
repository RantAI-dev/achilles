import type { TaskItem, TaskProject } from '../../../types/achilles';
import { isIsoDate } from '../../../lib/taskDates';
import { workChangeError } from '../../../lib/workHierarchy';
import type { CreateDraft, CustomWorkType } from './types';
import { applyTypePatch, isBug, isContent, isProposal, typeInfo } from './workflow';

export function infoForDraft(draft: CreateDraft, customTypes: CustomWorkType[]) {
  return typeInfo(draft.typeName, customTypes);
}

export function draftToTempTask(draft: CreateDraft, customTypes: CustomWorkType[]): TaskItem {
  const info = typeInfo(draft.typeName, customTypes);
  const typePatch = applyTypePatch(draft.typeName, customTypes);
  return {
    id: '__draft__',
    key: 'DRAFT-1',
    title: draft.title.trim(),
    issueType: typePatch.issueType ?? info.issueType,
    workType: typePatch.workType,
    completed: false,
    status: draft.status,
    dueDate: draft.dueDate,
    startDate: draft.startDate,
    bucket: 'upcoming',
    priority: draft.priority,
    parentId: draft.parentId || undefined,
    projectId: draft.projectId || undefined,
    assigneeId: draft.assigneeId || null,
    reporterId: draft.assigneeId || undefined,
    sourceType: 'personal',
    sourceLabel: 'Personal To-Do',
    sourceModule: 'tasks',
  };
}

export function validateCreateDraft(
  draft: CreateDraft,
  items: TaskItem[],
  projects: TaskProject[],
  customTypes: CustomWorkType[],
): string | null {
  const title = draft.title.trim();
  if (!title || title.length > 160) return 'Use a title of 1 to 160 characters.';
  if (draft.notes.length > 20_000) return 'Keep the description under 20,000 characters.';
  const type = typeInfo(draft.typeName, customTypes);
  if (draft.projectId) {
    const project = projects.find((p) => p.id === draft.projectId);
    if (!project || project.status === 'archived') return 'Choose an active project you can access.';
  }
  if (draft.startDate && draft.dueDate && draft.startDate > draft.dueDate) {
    return 'Start date must be on or before the due date.';
  }
  if (draft.parentId) {
    if (type.issueType === 'epic') return 'An epic must stay at the top level.';
    const temp = draftToTempTask(draft, customTypes);
    const issue = workChangeError([...items, temp], temp, { parentId: draft.parentId, title });
    if (issue) return issue;
  }
  if (isBug({ issueType: type.issueType, workType: type.workType })) {
    if (!draft.environment.trim()) return 'Add an environment for this bug.';
    if (!draft.severity.trim()) return 'Choose a severity for this bug.';
  }
  if (isContent({ issueType: type.issueType, workType: type.workType })) {
    if (!draft.channel.trim()) return 'Add a channel for this content.';
    if (!draft.publishDate) return 'Choose a publication date.';
  }
  if (isProposal({ issueType: type.issueType, workType: type.workType })) {
    if (!draft.account.trim()) return 'Add an account for this proposal.';
    const seats = Number(draft.seats);
    if (!Number.isInteger(seats) || seats <= 0) return 'Enter a positive number of seats.';
  }
  if (type.custom?.field) {
    const { label, type: fieldType } = type.custom.field;
    const value = draft.customValue.trim();
    if (!value) return `Enter ${label}.`;
    if (fieldType === 'number' && !Number.isFinite(Number(value))) return `Enter a valid number for ${label}.`;
    if (fieldType === 'date' && !isIsoDate(value)) return `Enter a valid date for ${label}.`;
  }
  return null;
}
