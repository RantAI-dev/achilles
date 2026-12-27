import { useAchilles } from '../../../../store/AchillesContext';
import type { TaskItem, TaskStatus } from '../../../../types/achilles';
import { workChangeError } from '../../../../lib/workHierarchy';
import { useDemoWorkNotifier } from '../../registryWork/demoWorkNotify';
import { directMoveBlocked } from '../../registryWork/workflow';
import { applyApprovalAction, type ApprovalAction } from '../approvals';
import { computeReadiness } from '../health';
import { getApproval, isApprovalTask } from '../items';
import { useDeliveryStore } from '../store';
import type { ProjectTabProps } from './context';
import { itemLabel } from './context';
import type { AddWorkPayload, ItemEditPatch } from './WorkItemDialogs';

const LOCKED = 'You cannot update this item right now.';
const REFUSED = 'This item could not be updated. Check your access and try again.';

/** Every change the project's Work tab can make. Each returns what went wrong, or null. */
export function useProjectWorkActions(tab: ProjectTabProps) {
  const { project, scopedItems, allItems, delivery, access, current, orgTeams, personaKey, commit } = tab;
  const { addTask, updateTask, showToast } = useAchilles();
  const notifier = useDemoWorkNotifier();
  const active = delivery.status === 'active' && project.status !== 'archived';
  const canAddWork = active && current.orgRole !== 'guest';
  const canEdit = (item: TaskItem) => active && access.canEditItem(item);

  const applyApproval = (
    item: TaskItem,
    actionType: ApprovalAction['type'],
    note: string
  ): string | null => {
    const approval = getApproval(item, delivery);
    if (!approval) return 'This work item is not an approval.';
    if (!access.canEditItem(item) || !active) return 'This approval cannot be changed right now.';
    const outcome = applyApprovalAction(
      delivery,
      item,
      {
        type: actionType,
        actorId: current.id,
        version: approval.version,
        note,
      } as ApprovalAction,
      { canReviseScope: access.canManage }
    );
    const nextDelivery = outcome.value?.delivery;
    if (nextDelivery && nextDelivery !== delivery) {
      commit(() => nextDelivery);
    }
    if (!outcome.ok) return outcome.error;
    if (outcome.value.taskStatus) {
      const updated = updateTask(item.id, { status: outcome.value.taskStatus });
      if (!updated) {
        return 'The approval was recorded, but the work item status could not be updated.';
      }
    }
    const updatedDelivery = nextDelivery ?? delivery;
    const newlyReady = scopedItems.filter((candidate) => {
      if (updatedDelivery.readyNotified?.[candidate.id]) return false;
      const deps = updatedDelivery.dependencies[candidate.id] ?? [];
      if (!deps.includes(item.id)) return false;
      return computeReadiness(candidate, allItems, updatedDelivery, project.id).ready;
    });
    if (newlyReady.length > 0) {
      commit((currentDelivery) => ({
        ...currentDelivery,
        readyNotified: {
          ...(currentDelivery.readyNotified ?? {}),
          ...Object.fromEntries(newlyReady.map((candidate) => [candidate.id, true])),
        },
      }));
      showToast(
        newlyReady.length === 1 ? `${itemLabel(newlyReady[0])} ready` : `${newlyReady.length} items ready`,
        'All prerequisites cleared.',
        'success'
      );
    }
    return null;
  };

  const moveTo = (item: TaskItem, to: TaskStatus): string | null => {
    if (!updateTask(item.id, { status: to })) return REFUSED;
    if (item.status !== to) notifier.notifyStatusChanged(item, to);
    return null;
  };

  /** Moves an item one way or another, after its prerequisites and subtasks allow it. */
  const advance = (item: TaskItem, to: TaskStatus): string | null => {
    if (!canEdit(item)) return LOCKED;
    if (isApprovalTask(item, delivery)) return 'Approval status changes through its decision.';
    const locked = directMoveBlocked(item);
    if (locked) return locked;
    if (to !== 'todo') {
      const readiness = computeReadiness(item, allItems, delivery, project.id);
      if (!readiness.ready) return readiness.reasons.join('; ');
    }
    const problem = workChangeError(allItems, item, { status: to });
    if (problem) return problem;
    return moveTo(item, to);
  };

  const approve = (item: TaskItem): string | null => {
    if (!canEdit(item)) return LOCKED;
    const readiness = computeReadiness(item, allItems, delivery, project.id);
    return readiness.ready ? applyApproval(item, 'approve', '') : readiness.reasons.join('; ');
  };

  const reopen = (item: TaskItem, reason: string): string | null => {
    if (!reason.trim()) return 'Enter a reason for reopening this completed item.';
    if (!canEdit(item)) return LOCKED;
    return moveTo(item, 'in_review');
  };

  const saveItem = (item: TaskItem, patch: ItemEditPatch): string | null => {
    if (!access.canEditItem(item) || !active) return 'You cannot update this item right now.';
    const updated = updateTask(item.id, {
      title: patch.title,
      assigneeId: patch.assigneeId,
      startDate: patch.startDate || undefined,
      dueDate: patch.dueDate,
      priority: patch.priority,
    });
    if (!updated) return REFUSED;
    if (patch.assigneeId !== item.assigneeId) notifier.notifyAssigned({ ...item, title: patch.title }, patch.assigneeId);
    return null;
  };

  const createWork = (payload: AddWorkPayload): string | null => {
    if (!canAddWork) return 'You cannot add work to this project right now.';
    const team = orgTeams.find((candidate) => candidate.id === payload.teamId);
    const taskId = addTask({
      title: payload.title,
      issueType: payload.issueType,
      priority: payload.priority,
      status: 'todo',
      dueDate: payload.dueDate || undefined,
      startDate: payload.startDate || undefined,
      projectId: project.id,
      parentId: payload.parentId || undefined,
      teamId: team?.id,
      assigneeId: payload.assigneeId,
      reporterId: current.id,
      sourceType: 'personal',
      sourceLabel: project.name,
      sourceModule: 'tasks',
    });
    if (!taskId) return 'The work item could not be created. Try again.';
    notifier.notifyCreated(taskId, { title: payload.title, projectId: project.id, teamId: team?.id, assigneeId: payload.assigneeId });
    useDeliveryStore.getState().setItemMeta(
      personaKey,
      project.id,
      taskId,
      {
        teamId: team?.id,
        teamLabel: team?.name ?? 'Unassigned',
        role: 'task',
      },
      delivery
    );
    return null;
  };

  return { active, canAddWork, canEdit, applyApproval, advance, approve, reopen, saveItem, createWork };
}

export type ProjectWorkActions = ReturnType<typeof useProjectWorkActions>;
