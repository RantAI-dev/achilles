import React, { useMemo } from 'react';
import { Button } from '../../../components/ui/button';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskItem, TaskStatus, UserProfile } from '../../../types/achilles';
import { useGuestCollaboratorIds } from '../../chat/useGuestCollaboratorIds';
import type { CustomWorkType } from './types';
import { directMoveBlocked, flowFor, statusForStage } from './workflow';

export const PRIORITIES: TaskItem['priority'][] = ['low', 'medium', 'high', 'urgent'];

export function statusChoicesFor(item: TaskItem, customTypes: CustomWorkType[]): { value: string; label: string }[] {
  const flow = flowFor(item, customTypes);
  const choices: { value: string; label: string }[] = [];
  flow.forEach((label, index) => {
    choices.push({ value: statusForStage(index), label });
  });
  if (item.status === 'backlog' || item.status === 'triage' || item.status === 'declined') {
    choices.unshift({
      value: item.status,
      label: item.status === 'declined' ? 'Declined' : item.status === 'triage' ? 'Triage' : 'Backlog',
    });
  }
  return choices;
}

export function useVisibleUsers(users: UserProfile[]): UserProfile[] {
  const { currentUser } = useAchilles();
  const guestCollaboratorIds = useGuestCollaboratorIds();
  return useMemo(
    () =>
      guestCollaboratorIds
        ? users.filter((user) => user.id === currentUser.id || guestCollaboratorIds.has(user.id))
        : users,
    [users, currentUser.id, guestCollaboratorIds],
  );
}

export const StatusControl: React.FC<{
  item: TaskItem;
  customTypes: CustomWorkType[];
  readOnly: boolean;
  onStatusChange: (status: TaskStatus) => void;
  className: string;
}> = ({ item, customTypes, readOnly, onStatusChange, className }) => {
  const locked = directMoveBlocked(item);
  const statusChoices = statusChoicesFor(item, customTypes);
  return (
    <select
      aria-label="Status"
      value={item.status}
      disabled={readOnly || !!locked}
      onChange={(event) => onStatusChange(event.target.value as TaskStatus)}
      className={className}
    >
      {statusChoices.map((choice) => (
        <option key={choice.value} value={choice.value}>
          {choice.label}
        </option>
      ))}
    </select>
  );
};

export const AssigneeControl: React.FC<{
  item: TaskItem;
  users: UserProfile[];
  readOnly: boolean;
  currentUserId?: string;
  patch: (patch: Partial<TaskItem>) => boolean;
  className: string;
}> = ({ item, users, readOnly, currentUserId, patch, className }) => {
  const visibleUsers = useVisibleUsers(users);
  return (
    <div className="w-full space-y-1.5">
      <select
        aria-label="Assignee"
        value={item.assigneeId ?? ''}
        disabled={readOnly}
        onChange={(event) => patch({ assigneeId: event.target.value || null })}
        className={className}
      >
        <option value="">Unassigned</option>
        {item.assigneeId && !visibleUsers.some((user) => user.id === item.assigneeId) && (
          <option value={item.assigneeId}>{item.assigneeId}</option>
        )}
        {visibleUsers.map((user) => (
          <option key={user.id} value={user.id}>
            {user.name}
          </option>
        ))}
      </select>
      {!item.assigneeId && !readOnly && currentUserId && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={(event) => {
            // The button goes away once assigned, so focus moves to the field it fills.
            event.currentTarget.parentElement?.querySelector('select')?.focus();
            patch({ assigneeId: currentUserId });
          }}
          className="h-7 px-2 text-xs max-md:h-11"
        >
          Assign to me
        </Button>
      )}
    </div>
  );
};

export const PriorityControl: React.FC<{
  item: TaskItem;
  readOnly: boolean;
  patch: (patch: Partial<TaskItem>) => boolean;
  className: string;
}> = ({ item, readOnly, patch, className }) => (
  <select
    aria-label="Priority"
    value={item.priority}
    disabled={readOnly}
    onChange={(event) => patch({ priority: event.target.value as TaskItem['priority'] })}
    className={className}
  >
    {PRIORITIES.map((priority) => (
      <option key={priority} value={priority}>
        {priority[0].toUpperCase() + priority.slice(1)}
      </option>
    ))}
  </select>
);

export interface WorkStepActionProps {
  locked: string | null;
  readOnly: boolean;
  completed?: boolean;
  nextLabel: string;
  nextGuard: string | null;
  onAdvance: () => void;
  actionRef?: React.RefObject<HTMLButtonElement | null>;
  variant?: 'footer' | 'phone';
}

export const WorkStepAction: React.FC<WorkStepActionProps> = ({
  locked,
  readOnly,
  completed = false,
  nextLabel,
  nextGuard,
  onAdvance,
  actionRef,
  variant = 'footer',
}) => {
  if (locked) return <span className="text-xs text-fg-3">{locked}</span>;
  if (readOnly) return <span className="text-xs text-fg-3">Read-only</span>;
  if (!nextLabel) return null;
  return (
    <>
      {nextGuard && (
        <span className={variant === 'footer' ? 'mr-auto text-xs text-fg-3' : 'text-xs text-fg-3'}>
          {nextGuard}
        </span>
      )}
      <Button
        ref={actionRef}
        type="button"
        disabled={!completed && !!nextGuard}
        onClick={onAdvance}
        className={variant === 'phone' ? 'h-11 w-full justify-center' : 'max-md:h-11'}
      >
        {nextLabel}
      </Button>
    </>
  );
};

export const DueDateControl: React.FC<{
  item: TaskItem;
  readOnly: boolean;
  patch: (patch: Partial<TaskItem>) => boolean;
  className: string;
}> = ({ item, readOnly, patch, className }) => (
  <input
    type="date"
    aria-label="Due date"
    value={item.dueDate ?? ''}
    disabled={readOnly}
    onChange={(event) => patch({ dueDate: event.target.value })}
    className={className}
  />
);
