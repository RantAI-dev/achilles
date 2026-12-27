import { UserAvatar } from '../../../../components/ui/UserAvatar';
import { formatTaskDueDate, isTaskOverdue } from '../../../../lib/taskDates';
import { workParent } from '../../../../lib/workHierarchy';
import type { TaskItem } from '../../../../types/achilles';
import type { OutlineItem } from '../../workOutline';
import { findTeamLook, teamVisual } from '../../workTeams/teamVisual';
import { STATUS_TONE_CLASS } from '../../taskVisuals';
import { kindOf, stageLabel } from '../../registryWork/workflow';
import type { CustomWorkType } from '../../registryWork/types';
import { approvalStatusText } from '../approvals';
import { computeReadiness, type DeliveryRisk } from '../health';
import { getApproval, isApprovalTask, isItemActive, isItemDone, publishDateOf } from '../items';
import type { ProjectTabProps } from './context';
import { displayTeamName } from './context';

const APPROVAL_TONE = {
  approved: 'cal-tone-green',
  rejected: 'cal-tone-red',
  changes_requested: 'cal-tone-orange',
  pending: 'cal-tone-purple',
} as const;

function statusOf(item: TaskItem, tab: ProjectTabProps, customTypes: CustomWorkType[]): OutlineItem['status'] {
  const approval = getApproval(item, tab.delivery);
  if (approval) return { label: approvalStatusText(approval.status), tone: APPROVAL_TONE[approval.status] };
  const label = item.issueType === 'epic' && item.status === 'backlog' ? 'To do' : stageLabel(item, customTypes);
  return { label, tone: STATUS_TONE_CLASS[item.status] };
}

export function projectOutlineItems(
  items: readonly TaskItem[],
  tab: ProjectTabProps,
  customTypes: CustomWorkType[],
  canAddWork: boolean,
): OutlineItem[] {
  const { delivery, orgTeams, users, project, allItems } = tab;
  const userById = new Map(users.map((user) => [user.id, user]));
  const children = new Map<string, TaskItem[]>();
  for (const item of items) {
    const parent = workParent(item);
    if (parent && isItemActive(item)) children.set(parent, [...(children.get(parent) ?? []), item]);
  }
  return items.map((item) => {
    const isEpic = item.issueType === 'epic';
    const approval = isApprovalTask(item, delivery);
    const done = isItemDone(item, delivery);
    const readiness = computeReadiness(item, allItems, delivery, project.id);
    // An open subtask shows in the count beside the title; only a prerequisite blocks.
    const blocked = !done && !isEpic && (readiness.waiting.length > 0 || readiness.restrictedDependency);
    const publish = publishDateOf(item, delivery);
    const date = publish || item.dueDate;
    const person = item.assigneeId ? userById.get(item.assigneeId) : undefined;
    const team = displayTeamName(item, delivery, orgTeams);
    const below = children.get(item.id) ?? [];
    return {
      id: item.id,
      parentId: workParent(item),
      isEpic,
      done,
      key: item.key ?? 'Work',
      title: item.title,
      kind: approval ? 'Approval' : publish && kindOf(item) === 'Task' ? 'Content' : kindOf(item),
      team: team === 'Unassigned' ? undefined : team,
      teamTone: teamVisual(team, findTeamLook(orgTeams, team)).tone,
      status: statusOf(item, tab, customTypes),
      blockedReason: blocked ? readiness.reasons.join('; ') : undefined,
      priority: item.priority,
      person: person && { name: person.name, avatar: <UserAvatar user={person} size="xs" /> },
      due: date ? formatTaskDueDate(date, { completed: done, status: item.status }) : undefined,
      late: !!date && isTaskOverdue(date, done, item.status),
      points: item.storyPoints,
      progress: { done: below.filter((child) => isItemDone(child, delivery)).length, total: below.length },
      canAddChild: canAddWork && !approval && (isEpic || !done),
    };
  });
}

/** One sentence for the banner: the shared cause when there is one, else the first problem or a count. */
export function riskHeadline(causes: readonly DeliveryRisk[], tab: ProjectTabProps): string {
  const { scopedItems, allItems, delivery, orgTeams, project } = tab;
  const atRisk = [...new Set(causes.flatMap((cause) => (cause.itemId ? [cause.itemId] : [])))];
  const teams = atRisk.map((id) => {
    const item = scopedItems.find((row) => row.id === id);
    const waiting = item ? computeReadiness(item, allItems, delivery, project.id).waiting : [];
    const names = new Set(waiting.map((row) => (isApprovalTask(row, delivery) ? displayTeamName(row, delivery, orgTeams) : '')));
    return names.size === 1 ? [...names][0]! : '';
  });
  if (atRisk.length > 1 && teams[0] && teams[0] !== 'Unassigned' && teams.every((name) => name === teams[0])) {
    return `${atRisk.length} items need ${teams[0]} approval`;
  }
  if (causes.length === 1) return causes[0]!.label;
  if (atRisk.length === 1) {
    const item = scopedItems.find((row) => row.id === atRisk[0]);
    if (item && causes.every((cause) => cause.itemId)) return `${item.key ?? item.title} has ${causes.length} delivery risks`;
  }
  return `${causes.length} delivery risks need attention`;
}
