import type { TaskStatus } from '../../../../types/achilles';

export const STAGE_CATEGORIES = ['todo', 'in_progress', 'in_review', 'done'] as const;

export const BUILTIN_TYPE_KEYS = [
  'task',
  'story',
  'bug',
  'epic',
  'content',
  'proposal',
  'approval',
  'request',
] as const;

const TYPE_LABELS: Record<string, string> = {
  task: 'Task',
  story: 'Story',
  bug: 'Bug',
  epic: 'Epic',
  content: 'Content',
  proposal: 'Proposal',
  approval: 'Approval',
  request: 'Request',
};

const FLOWS: Record<string, readonly [string, string, string, string]> = {
  task: ['To do', 'In progress', 'In review', 'Done'],
  story: ['Backlog', 'In development', 'In review', 'Done'],
  bug: ['Backlog', 'In progress', 'QA', 'Done'],
  content: ['Draft', 'In review', 'Scheduled', 'Published'],
  proposal: ['Draft', 'Internal review', 'Sent', 'Accepted'],
  approval: ['Requested', 'Changes requested', 'In review', 'Approved'],
  request: ['Accepted', 'In progress', 'In review', 'Done'],
  epic: ['To do', 'In progress', 'In review', 'Done'],
};

export function typeLabel(typeKey: string): string {
  const key = typeKey.trim();
  if (!key) return 'Work';
  const known = TYPE_LABELS[key.toLowerCase()];
  if (known) return known;
  return key[0]!.toUpperCase() + key.slice(1);
}

export function flowLabels(typeKey: string): readonly [string, string, string, string] {
  return FLOWS[typeKey.toLowerCase()] ?? FLOWS.task!;
}

export function statusLabel(typeKey: string, category: string): string {
  if (category === 'triage') return 'Triage';
  if (category === 'backlog') return 'Backlog';
  if (category === 'declined') return 'Declined';
  const index = STAGE_CATEGORIES.indexOf(category as (typeof STAGE_CATEGORIES)[number]);
  if (index >= 0) return flowLabels(typeKey)[index]!;
  if (!category) return 'Unknown';
  return category[0]!.toUpperCase() + category.slice(1).replace(/_/g, ' ');
}

export function stageIndex(category: string): 0 | 1 | 2 | 3 {
  if (category === 'in_progress') return 1;
  if (category === 'in_review') return 2;
  if (category === 'done' || category === 'declined') return 3;
  return 0;
}

export function canMoveStage(type: string, from: string, to: string): boolean {
  if (isTerminal(from)) return to === 'in_review';
  return stageIndex(to) <= stageIndex(from) + 1 || (type === 'task' && to === 'done');
}

export function statusForIcon(category: string): TaskStatus {
  if (
    category === 'triage' ||
    category === 'backlog' ||
    category === 'todo' ||
    category === 'in_progress' ||
    category === 'in_review' ||
    category === 'done' ||
    category === 'declined'
  ) {
    return category;
  }
  return 'todo';
}

export function isTerminal(category: string): boolean {
  return category === 'done' || category === 'declined';
}

export function priorityLabel(priority: string): string {
  if (!priority) return 'None';
  return priority[0]!.toUpperCase() + priority.slice(1);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function todayIsoLocal(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function formatDateOnly(value: string | null | undefined): string {
  if (!value) return '—';
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return value;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const label = `${MONTHS[month] ?? match[2]} ${day}`;
  return year === new Date().getFullYear() ? label : `${label}, ${year}`;
}

export function isOverdue(value: string | null | undefined, category: string): boolean {
  if (!value || isTerminal(category)) return false;
  return value < todayIsoLocal();
}

export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

const HISTORY_EVENTS: Record<string, string> = {
  created: 'Created',
  updated: 'Updated',
  archived: 'Archived',
  restored: 'Restored',
  transitioned: 'Status changed',
  completed: 'Completed',
  reopened: 'Reopened',
  commented: 'Commented',
  moved: 'Moved',
  reparented: 'Parent changed',
  links_updated: 'Links updated',
  checklist_promoted: 'Checklist promoted',
  approval_requested: 'Approval requested',
  approval_decided: 'Approval decided',
  approval_resubmitted: 'Approval resubmitted',
};

export function historyEventLabel(event: string): string {
  return HISTORY_EVENTS[event] ?? event.replace(/_/g, ' ');
}

export function reasonLabel(reason: string): string {
  const known: Record<string, string> = {
    direct: 'Direct',
    feature: 'Feature',
    project: 'Project',
  };
  return known[reason] ?? reason;
}

/** Server codes such as `in_review` as words a person reads. */
export function sentenceCase(code: string): string {
  const words = code.replace(/_/g, ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : words;
}

/** "1 item", "3 items". */
export function countOf(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

export function shortId(id: string): string {
  return id.slice(0, 8);
}
