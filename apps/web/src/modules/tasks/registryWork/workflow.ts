import type { TaskIssueType, TaskStatus } from '../../../types/achilles';
import type { TaskItem } from '../../../types/achilles';
import { workParent } from '../../../lib/workHierarchy';
import type { CustomWorkType, TypeOption } from './types';

export const DEFAULT_STAGES: [string, string, string, string] = ['To do', 'In progress', 'In review', 'Done'];

const STANDARD_FLOWS: Record<string, [string, string, string, string]> = {
  Epic: ['To do', 'In progress', 'In review', 'Done'],
  Story: ['Backlog', 'In development', 'In review', 'Done'],
  Bug: ['Backlog', 'In progress', 'QA', 'Done'],
  Content: ['Draft', 'In review', 'Scheduled', 'Published'],
  Proposal: ['Draft', 'Internal review', 'Sent', 'Accepted'],
  Approval: ['Requested', 'Changes requested', 'In review', 'Approved'],
  Request: ['Accepted', 'In progress', 'In review', 'Done'],
  Task: ['To do', 'In progress', 'In review', 'Done'],
};

export const BUILTIN_TYPE_OPTIONS: TypeOption[] = [
  { name: 'Task', issueType: 'task' },
  { name: 'Story', issueType: 'story' },
  { name: 'Bug', issueType: 'bug' },
  { name: 'Epic', issueType: 'epic' },
  { name: 'Content', issueType: 'task', workType: 'Content' },
  { name: 'Proposal', issueType: 'task', workType: 'Proposal' },
  { name: 'Approval', issueType: 'task', workType: 'Approval' },
  { name: 'Request', issueType: 'task', workType: 'Request' },
];

export const RESERVED_TYPE_NAMES = ['feature', 'subtask'];

export const kindOf = (item: Pick<TaskItem, 'issueType' | 'workType'>): string => {
  const explicit = item.workType?.trim();
  if (explicit) return explicit;
  const type = item.issueType ?? 'task';
  return { epic: 'Epic', story: 'Story', task: 'Task', bug: 'Bug' }[type] ?? 'Task';
};

export const isEpic = (item: Pick<TaskItem, 'issueType'>) => item.issueType === 'epic';
export const isApproval = (item: Pick<TaskItem, 'issueType' | 'workType'>) => kindOf(item) === 'Approval';
export const isBug = (item: Pick<TaskItem, 'issueType' | 'workType'>) => kindOf(item) === 'Bug';
export const isContent = (item: Pick<TaskItem, 'issueType' | 'workType'>) => kindOf(item) === 'Content';
export const isProposal = (item: Pick<TaskItem, 'issueType' | 'workType'>) => kindOf(item) === 'Proposal';
export const isPlainTask = (item: Pick<TaskItem, 'issueType' | 'workType'>) => kindOf(item) === 'Task';

export function typeOptions(customTypes: CustomWorkType[] = []): TypeOption[] {
  return [
    ...BUILTIN_TYPE_OPTIONS,
    ...customTypes.map((custom) => ({
      name: custom.name,
      issueType: 'task' as TaskIssueType,
      workType: custom.name,
      custom,
    })),
  ];
}

export function typeInfo(kind: string, customTypes: CustomWorkType[] = []): TypeOption {
  const found = typeOptions(customTypes).find((option) => option.name === kind);
  if (found) return found;
  return { name: kind, issueType: 'task', workType: kind };
}

export function applyTypePatch(kind: string, customTypes: CustomWorkType[] = []): Pick<TaskItem, 'issueType' | 'workType'> {
  const info = typeInfo(kind, customTypes);
  return { issueType: info.issueType, workType: info.workType };
}

export function flowFor(
  item: Pick<TaskItem, 'issueType' | 'workType'>,
  customTypes: CustomWorkType[] = [],
): [string, string, string, string] {
  const kind = kindOf(item);
  const custom = customTypes.find((type) => type.name === kind);
  if (custom) return custom.stages;
  return STANDARD_FLOWS[kind] ?? STANDARD_FLOWS.Task;
}

export function flowKey(item: Pick<TaskItem, 'issueType' | 'workType'>, customTypes: CustomWorkType[] = []): string {
  const kind = kindOf(item);
  return customTypes.some((type) => type.name === kind) ? `custom:${kind}` : kind;
}

export function stageIndex(status: TaskStatus): 0 | 1 | 2 | 3 {
  if (status === 'in_progress') return 1;
  if (status === 'in_review') return 2;
  if (status === 'done' || status === 'declined') return 3;
  return 0;
}

export function statusForStage(index: number): TaskStatus {
  return (['todo', 'in_progress', 'in_review', 'done'] as const)[Math.max(0, Math.min(3, index))] ?? 'todo';
}

export function stageLabel(
  item: Pick<TaskItem, 'issueType' | 'workType' | 'status'>,
  customTypes: CustomWorkType[] = [],
): string {
  if (item.status === 'declined') return 'Declined';
  if (item.status === 'triage') return 'Triage';
  return flowFor(item, customTypes)[stageIndex(item.status)];
}

/** Status changes that never go through the ordinary transition path. */
export function directMoveBlocked(item: Pick<TaskItem, 'issueType' | 'workType'>): string | null {
  if (item.issueType === 'epic') return 'Epic status follows its children.';
  if (isApproval(item)) return 'Approval status changes through its decision.';
  return null;
}

/** Why work cannot repeat, short enough for one line beside the field; null when it can. */
export function repeatBlockReason(item: TaskItem, items: TaskItem[]): string | null {
  if (!isPlainTask(item)) return 'Tasks only';
  if (workParent(item)) return 'Not for child work';
  if (items.some((row) => workParent(row) === item.id)) return 'Not with child work';
  return item.dueDate ? null : 'Needs a due date';
}

export function isRepeatEligible(item: TaskItem, items: TaskItem[]): boolean {
  return repeatBlockReason(item, items) === null;
}

export function customTypeError(name: string, stages: string[], customTypes: CustomWorkType[]): string | null {
  const trimmed = name.trim();
  if (!/^[\p{L}][\p{L}0-9 -]{0,31}$/u.test(trimmed)) {
    return 'Choose a unique work type with up to 32 letters, numbers, spaces or dashes.';
  }
  const lower = trimmed.toLowerCase();
  if (
    BUILTIN_TYPE_OPTIONS.some((option) => option.name.toLowerCase() === lower) ||
    RESERVED_TYPE_NAMES.includes(lower) ||
    customTypes.some((type) => type.name.toLowerCase() === lower)
  ) {
    return 'Choose a unique work type with up to 32 letters, numbers, spaces or dashes.';
  }
  const clean = stages.map((stage) => stage.trim());
  if (clean.some((stage) => !stage || stage.length > 32)) return 'Name each workflow stage with 1 to 32 characters.';
  if (new Set(clean.map((stage) => stage.toLowerCase())).size !== 4) return 'Use a distinct name for each stage.';
  return null;
}

export function customFieldValue(draftValue: string, type: 'number' | 'date' | 'text'): string | null {
  const value = draftValue.trim();
  if (type === 'number') {
    if (!value || !Number.isFinite(Number(value))) return null;
    return value;
  }
  if (type === 'date') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    return value;
  }
  return value || null;
}

/** The default type for Add child: keeps the parent's type when it can be a child. */
export function childTypeName(item: TaskItem, customTypes: CustomWorkType[] = []): string {
  if (item.issueType === 'epic' || isApproval(item)) return 'Task';
  const kind = kindOf(item);
  if (customTypes.some((type) => type.name === kind)) return kind;
  return BUILTIN_TYPE_OPTIONS.some((option) => option.name === kind) ? kind : 'Task';
}
