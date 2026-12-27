import type { TaskItem, TaskProject, Team } from '../../../types/achilles';
import { countDeliverableProgress } from '../deliverableProgress';
import { budgetSummary } from './budget';
import { formatDate, maxIso, todayOr } from './dates';
import {
  activeDeliverables,
  asWorkItem,
  dependenciesOf,
  directChildrenOf,
  getApproval,
  isApprovalTask,
  isDeliverable,
  isItemActive,
  isItemDone,
  itemKeyLabel,
  parentOf,
  projectItems,
  publishDateOf,
  teamIdentity,
} from './items';
import type { ProjectDeliveryState, WorkItem } from './types';

export type ProjectHealth =
  | 'Archived'
  | 'Accepted'
  | 'At risk'
  | 'Planning'
  | 'Complete'
  | 'Ready to launch'
  | 'On track';

export type RiskKind =
  | 'target'
  | 'publish'
  | 'parent_due'
  | 'overdue'
  | 'blocker'
  | 'milestone'
  | 'dependency_order'
  | 'risk'
  | 'budget'
  | 'approval'
  | 'restricted';

export interface DeliveryRisk {
  kind: RiskKind;
  label: string;
  itemId?: string;
  restricted?: boolean;
}

export interface ProgressSummary {
  done: number;
  total: number;
  pct: number;
}

export interface HealthResult {
  health: ProjectHealth;
  causes: DeliveryRisk[];
  visibleCauses: DeliveryRisk[];
  progress: ProgressSummary;
  deliverables: TaskItem[];
}

export interface ReadinessResult {
  ready: boolean;
  waiting: TaskItem[];
  openChildren: TaskItem[];
  restrictedDependency: boolean;
  reasons: string[];
}

export function computeProgress(
  allItems: TaskItem[],
  projectId: string,
  delivery?: ProjectDeliveryState
): ProgressSummary {
  const scoped = projectItems(allItems, projectId);
  const { done, total } = countDeliverableProgress(
    scoped.map((item) => ({
      id: item.id,
      parentId: asWorkItem(item).parentId,
      isEpic: item.issueType === 'epic',
      active: isItemActive(item),
      done: delivery ? isItemDone(item, delivery) : item.status === 'done' || Boolean(item.completed),
    })),
  );
  return { done, total, pct: total ? Math.round((done / total) * 100) : 0 };
}

/** A project's phase status wins over risks; risks win over progress. */
export function computeDeliveryRisks(
  project: TaskProject,
  allItems: TaskItem[],
  delivery: ProjectDeliveryState,
  todayInput?: string
): DeliveryRisk[] {
  const today = todayOr(todayInput);
  if (project.status === 'archived' || delivery.status === 'archived' || delivery.status === 'accepted') {
    return [];
  }
  const scoped = projectItems(allItems, project.id);
  const openWork = scoped.filter(
    (item) => item.issueType !== 'epic' && isItemActive(item) && !isItemDone(item, delivery)
  );
  const causes: DeliveryRisk[] = [];
  const add = (risk: DeliveryRisk) => {
    const duplicate = causes.some(
      (candidate) =>
        candidate.kind === risk.kind &&
        candidate.itemId === risk.itemId &&
        candidate.label === risk.label
    );
    if (!duplicate) causes.push(risk);
  };

  for (const item of openWork) {
    const key = itemKeyLabel(item);
    const publish = publishDateOf(item, delivery);
    const end = maxIso(item.dueDate, publish);
    if (end && end > delivery.targetDate) {
      add({
        kind: 'target',
        itemId: item.id,
        label: `${key} finishes ${formatDate(end)}, after the ${formatDate(delivery.targetDate)} project target`,
      });
    }
    if (publish && item.dueDate && item.dueDate > publish) {
      add({
        kind: 'publish',
        itemId: item.id,
        label: `Due ${formatDate(item.dueDate)} falls after publication on ${formatDate(publish)}`,
      });
    }
    const parent = parentOf(item, scoped);
    if (parent && end && parent.dueDate && end > parent.dueDate) {
      add({
        kind: 'parent_due',
        itemId: item.id,
        label: `${key} finishes ${formatDate(end)}, after parent ${itemKeyLabel(parent)} is due on ${formatDate(parent.dueDate)}`,
      });
    }
    if (item.dueDate && item.dueDate < today) {
      add({
        kind: 'overdue',
        itemId: item.id,
        label: `${key} is overdue since ${formatDate(item.dueDate)}`,
      });
    }
    const dependency = dependenciesOf(item, allItems, delivery);
    if (dependency.restricted) {
      add({
        kind: 'blocker',
        itemId: item.id,
        label: 'Restricted dependency',
        restricted: true,
      });
    }
    const waiting = dependency.ids
      .map((id) => scoped.find((candidate) => candidate.id === id) ?? allItems.find((candidate) => candidate.id === id))
      .filter((candidate): candidate is TaskItem => Boolean(candidate && !isItemDone(candidate, delivery)));
    if (waiting.length) {
      add({
        kind: 'blocker',
        itemId: item.id,
        label: `Waiting on ${waiting.map(itemKeyLabel).join(', ')}`,
      });
      for (const prerequisite of waiting) {
        const readyAt = maxIso(prerequisite.dueDate, publishDateOf(prerequisite, delivery));
        if (readyAt && item.dueDate && readyAt > item.dueDate) {
          add({
            kind: 'dependency_order',
            itemId: item.id,
            label: `${itemKeyLabel(prerequisite)} is due ${formatDate(readyAt)}, after this item on ${formatDate(item.dueDate)}`,
          });
        }
      }
    }
    const openChildren = directChildrenOf(item, scoped).filter(
      (child) => !isItemDone(child, delivery)
    );
    if (openChildren.length) {
      add({
        kind: 'blocker',
        itemId: item.id,
        label: `Waiting on ${openChildren.length} open subtask${openChildren.length === 1 ? '' : 's'}`,
      });
    }
  }

  for (const item of scoped) {
    if (!isApprovalTask(item, delivery)) continue;
    const approval = getApproval(item, delivery);
    if (approval?.status === 'rejected') {
      add({
        kind: 'approval',
        itemId: item.id,
        label: `Approval "${item.title}" was rejected and needs a revised scope`,
      });
    }
  }

  for (const milestone of delivery.milestones) {
    if (!milestone.required || milestone.done) continue;
    if (milestone.date > delivery.targetDate) {
      add({
        kind: 'milestone',
        label: `Required milestone "${milestone.title}" is past the project target`,
      });
    } else if (milestone.date < today) {
      add({
        kind: 'milestone',
        label: `Required milestone "${milestone.title}" is overdue since ${formatDate(milestone.date)}`,
      });
    }
  }

  for (const risk of delivery.risks) {
    if (!risk.resolved && risk.severity === 'High') {
      add({ kind: 'risk', label: `High risk: ${risk.title}` });
    }
  }

  if (budgetSummary(delivery.budget).overrun) {
    add({ kind: 'budget', label: 'Budget is overrun' });
  }

  return causes;
}

export interface HealthOptions {
  today?: string;
  canReadBudget?: boolean;
  linkedProducts?: string[];
}

export function computeProjectHealth(
  project: TaskProject,
  allItems: TaskItem[],
  delivery: ProjectDeliveryState,
  options: HealthOptions = {}
): HealthResult {
  const today = todayOr(options.today);
  const deliverables = activeDeliverables(allItems, project.id);
  const progress = computeProgress(allItems, project.id, delivery);
  const allCauses = computeDeliveryRisks(project, allItems, delivery, today);
  const visibleCauses = allCauses.filter((cause) => cause.kind !== 'budget' || options.canReadBudget !== false);

  const isArchived = project.status === 'archived' || delivery.status === 'archived';
  const isAccepted = delivery.status === 'accepted';
  let health: ProjectHealth;
  if (isArchived) {
    health = 'Archived';
  } else if (isAccepted) {
    health = 'Accepted';
  } else if (allCauses.length > 0) {
    health = 'At risk';
  } else if (deliverables.length === 0) {
    health = 'Planning';
  } else if (progress.done === progress.total) {
    const launch = (options.linkedProducts?.length ?? 0) > 0 || project.key === 'Q4L';
    health = launch ? 'Ready to launch' : 'Complete';
  } else {
    health = 'On track';
  }

  const shownCauses =
    visibleCauses.length === 0 && allCauses.length > 0
      ? [{ kind: 'restricted' as const, label: 'A restricted delivery issue is open', restricted: true }]
      : visibleCauses;

  return { health, causes: allCauses, visibleCauses: shownCauses, progress, deliverables };
}

export function computeReadiness(
  item: TaskItem,
  allItems: TaskItem[],
  delivery: ProjectDeliveryState,
  projectId: string
): ReadinessResult {
  const scoped = projectItems(allItems, projectId);
  const dependency = dependenciesOf(item, scoped, delivery);
  const waiting = dependency.ids
    .map((id) => scoped.find((candidate) => candidate.id === id) ?? allItems.find((candidate) => candidate.id === id))
    .filter((candidate): candidate is TaskItem => Boolean(candidate && !isItemDone(candidate, delivery)));
  const openChildren = directChildrenOf(item, scoped).filter(
    (child) => !isItemDone(child, delivery)
  );
  const reasons: string[] = [];
  if (dependency.restricted) reasons.push('Waiting on a restricted dependency');
  if (waiting.length) reasons.push(`Waiting on ${waiting.map(itemKeyLabel).join(', ')}`);
  if (openChildren.length) {
    reasons.push(
      `Waiting on ${openChildren.length} open subtask${openChildren.length === 1 ? '' : 's'}`
    );
  }
  return {
    ready: waiting.length === 0 && openChildren.length === 0 && !dependency.restricted,
    waiting,
    openChildren,
    restrictedDependency: dependency.restricted,
    reasons,
  };
}

export interface TeamProgressRow {
  key: string;
  label: string;
  done: number;
  total: number;
  pct: number;
  items: TaskItem[];
}

/**
 * A team counts its own deliverables and subtasks assigned under its deliverables. Team totals may
 * exceed the project total because a shared subtask counts under its parent's team.
 */
export function computeTeamProgress(
  allItems: TaskItem[],
  projectId: string,
  delivery: ProjectDeliveryState,
  orgTeams: Team[] = []
): TeamProgressRow[] {
  const scoped = projectItems(allItems, projectId);
  const rows = new Map<string, { label: string; items: Map<string, TaskItem> }>();
  const ensure = (identity: { key: string; label: string }) => {
    let row = rows.get(identity.key);
    if (!row) {
      row = { label: identity.label, items: new Map() };
      rows.set(identity.key, row);
    }
    return row;
  };

  for (const item of scoped) {
    if (!isItemActive(item) || item.issueType === 'epic') continue;
    if (isDeliverable(item, scoped)) {
      const row = ensure(teamIdentity(item, delivery, orgTeams));
      row.items.set(item.id, item);
      continue;
    }
    let root = parentOf(item, scoped);
    while (root && !isDeliverable(root, scoped)) {
      root = parentOf(root, scoped);
    }
    if (root) {
      const row = ensure(teamIdentity(root, delivery, orgTeams));
      row.items.set(item.id, item);
    }
  }

  return [...rows.entries()]
    .map(([key, row]) => {
      const items = [...row.items.values()];
      const done = items.filter((item) => isItemDone(item, delivery)).length;
      return {
        key,
        label: row.label,
        items,
        done,
        total: items.length,
        pct: items.length ? Math.round((done / items.length) * 100) : 0,
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function itemTeamLabel(item: TaskItem, delivery: ProjectDeliveryState, orgTeams: Team[] = []): string {
  return teamIdentity(item, delivery, orgTeams).label;
}

export function isWorkItem(item: TaskItem): item is WorkItem {
  return Boolean(item) && Boolean(asWorkItem(item));
}
