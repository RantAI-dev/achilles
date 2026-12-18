import type { TaskItem, TaskStatus } from '../../../types/achilles';
import { getApproval, isApprovalTask } from './items';
import { nowIso } from './dates';
import type {
  ApprovalEvent,
  ApprovalState,
  ProjectDeliveryState,
} from './types';

export type ApprovalAction =
  | { type: 'approve'; actorId: string; version?: number; note?: string; now?: string }
  | { type: 'request_changes'; actorId: string; version?: number; note: string; now?: string }
  | { type: 'resubmit'; actorId: string; version?: number; note: string; now?: string }
  | { type: 'reject'; actorId: string; version?: number; note: string; now?: string }
  | { type: 'revise_scope'; actorId: string; version?: number; note: string; now?: string }

export interface ApprovalActionResult {
  delivery: ProjectDeliveryState;
  taskStatus?: TaskStatus;
  ignored?: boolean;
}

export type ApprovalOutcome =
  | { ok: true; value: ApprovalActionResult }
  | { ok: false; error: string; value: ApprovalActionResult };

let eventCounter = 0;
function eventId(): string {
  eventCounter += 1;
  return `aprv-${Date.now().toString(36)}-${eventCounter}`;
}

function noteError(note: string, required: boolean): string | null {
  const trimmed = (note ?? '').trim();
  if (required && !trimmed) return 'Enter a reason for this decision.';
  if (trimmed.length > 500) return 'Keep the note under 500 characters.';
  return null;
}

export function applyApprovalAction(
  delivery: ProjectDeliveryState,
  task: TaskItem,
  action: ApprovalAction,
  options: { canReviseScope?: boolean } = {}
): ApprovalOutcome {
  if (!isApprovalTask(task, delivery)) {
    return {
      ok: false,
      error: 'This work item is not an approval.',
      value: { delivery },
    };
  }
  const current: ApprovalState =
    delivery.approvals[task.id] ??
    getApproval(task, delivery) ?? {
      status: 'pending',
      version: 1,
      reason: '',
      revisionNote: '',
      history: [],
    };
  const now = action.now ?? nowIso();
  const eventBase = {
    at: now,
    actorId: action.actorId,
    version: action.version ?? current.version,
  };

  const append = (state: ApprovalState, event: Omit<ApprovalEvent, 'id'>): ApprovalState => ({
    ...state,
    history: [...state.history, { id: eventId(), ...event }],
  });

  const commit = (
    next: ApprovalState,
    taskStatus?: TaskStatus,
    ignored?: boolean
  ): ApprovalOutcome => ({
    ok: true,
    value: {
      delivery: {
        ...delivery,
        approvals: { ...delivery.approvals, [task.id]: next },
      },
      taskStatus,
      ignored,
    },
  });

  if (action.version !== undefined && action.version !== current.version) {
    const audited = append(current, {
      ...eventBase,
      action: `${action.type} ignored`,
      note: `Stale decision for version ${action.version}; current version is ${current.version}.`,
      ignored: true,
    });
    return {
      ok: false,
      error: 'This decision was for an older revision. Review the latest version before acting.',
      value: {
        delivery: {
          ...delivery,
          approvals: { ...delivery.approvals, [task.id]: audited },
        },
        ignored: true,
      },
    };
  }

  const fail = (error: string): ApprovalOutcome => ({
    ok: false,
    error,
    value: { delivery },
  });

  if (action.type === 'approve') {
    const noteErr = noteError(action.note ?? '', false);
    if (noteErr) return fail(noteErr);
    if (current.status === 'approved') return fail('This approval is already approved.');
    if (current.status === 'changes_requested') {
      return fail('Resubmit the revision before this approval can be approved.');
    }
    if (current.status === 'rejected') {
      return fail('Revise the scope before this rejection can be reviewed again.');
    }
    const next = append(
      { ...current, status: 'approved', reason: '' },
      { ...eventBase, action: 'approved', note: (action.note ?? '').trim() }
    );
    return commit(next, 'done');
  }

  const textErr = noteError(action.note, true);
  if (textErr) return fail(textErr);

  if (action.type === 'request_changes') {
    if (current.status !== 'pending') {
      return fail('Changes can only be requested on a pending approval.');
    }
    const next = append(
      { ...current, status: 'changes_requested', reason: action.note.trim() },
      { ...eventBase, action: 'changes_requested', note: action.note.trim() }
    );
    return commit(next, 'in_progress');
  }

  if (action.type === 'resubmit') {
    if (current.status !== 'changes_requested') {
      return fail('Only an approval with requested changes can be resubmitted.');
    }
    const note = action.note.trim();
    const next = append(
      {
        ...current,
        status: 'pending',
        version: current.version + 1,
        reason: '',
        revisionNote: note,
      },
      { ...eventBase, version: current.version + 1, action: 'resubmitted', note }
    );
    return commit(next, 'in_review');
  }

  if (action.type === 'reject') {
    if (current.status !== 'pending' && current.status !== 'changes_requested') {
      return fail('Only an open approval can be rejected.');
    }
    const note = action.note.trim();
    const next = append(
      { ...current, status: 'rejected', reason: note },
      { ...eventBase, action: 'rejected', note }
    );
    return commit(next, 'in_progress');
  }

  if (action.type === 'revise_scope') {
    if (current.status !== 'rejected') {
      return fail('Scope can only be revised after a final rejection.');
    }
    if (options.canReviseScope === false) {
      return fail('Only the project lead can revise the scope for a rejected approval.');
    }
    const note = action.note.trim();
    const next = append(
      {
        ...current,
        status: 'pending',
        version: current.version + 1,
        reason: '',
        revisionNote: note,
      },
      { ...eventBase, version: current.version + 1, action: 'scope_revised', note }
    );
    return commit(next, 'in_review');
  }

  return fail('Unknown approval action.');
}

export function approvalStatusText(status: ApprovalState['status']): string {
  switch (status) {
    case 'approved':
      return 'Approved';
    case 'changes_requested':
      return 'Changes requested';
    case 'rejected':
      return 'Rejected';
    default:
      return 'In review';
  }
}
