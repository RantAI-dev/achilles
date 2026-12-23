import type { TaskItem, TaskProject } from '../../../types/achilles';
import { addCalendarDays, maxIso, todayOr } from './dates';
import { activeDeliverables } from './items';
import { buildTemplatePlan } from './templates';
import type {
  BudgetState,
  HandoverState,
  OutcomeState,
  ProjectDeliveryState,
  ProjectTemplateId,
} from './types';

export function emptyHandover(): HandoverState {
  return {
    status: 'none',
    receiverId: '',
    packageSummary: '',
    evidence: '',
    residualRiskAccepted: false,
    releaseConfirmed: false,
    history: [],
  };
}

export function defaultTargetDate(
  project: TaskProject,
  allItems: TaskItem[],
  todayInput?: string
): string {
  if (project.key === 'Q4L') return '2026-12-15';
  const today = todayOr(todayInput);
  const dues = activeDeliverables(allItems, project.id)
    .map((item) => item.dueDate)
    .filter(Boolean);
  return maxIso(...dues) ?? addCalendarDays(today, 14);
}

export function defaultOutcome(
  project: TaskProject,
  targetDate: string
): OutcomeState {
  if (project.key === 'Q4L') {
    return {
      label: 'Trial-to-paid conversion',
      unit: '%',
      baseline: 8,
      target: 12,
      actual: null,
      reviewDate: '2027-01-14',
      source: '',
      learning: '',
      ownerId: project.leadId,
      observations: [],
    };
  }
  return {
    label: '',
    unit: 'count',
    baseline: 0,
    target: 1,
    actual: null,
    reviewDate: addCalendarDays(targetDate, 7),
    source: '',
    learning: '',
    ownerId: project.leadId,
    observations: [],
  };
}

export function defaultMilestones(project: TaskProject, _targetDate: string): ProjectDeliveryState['milestones'] {
  if (project.key !== 'Q4L') return [];
  return [
    { id: 'q4l-m-brief', title: 'Brief approved', date: '2026-12-11', done: true, required: false },
    { id: 'q4l-m-beta', title: 'Beta ready', date: '2026-12-05', done: true, required: false },
    { id: 'q4l-m-review', title: 'Launch review', date: '2026-12-12', done: false, required: false },
  ];
}

export function defaultBudget(): BudgetState {
  return { currency: 'USD', budget: 0, spent: 0, committed: 0 };
}

export function defaultDelivery(
  project: TaskProject,
  allItems: TaskItem[],
  todayInput?: string
): ProjectDeliveryState {
  const today = todayOr(todayInput);
  const targetDate = defaultTargetDate(project, allItems, today);
  return {
    status: project.status === 'archived' ? 'archived' : 'active',
    targetDate,
    originalTargetDate: targetDate,
    targetChanges: [],
    budget: defaultBudget(),
    risks: [],
    milestones: defaultMilestones(project, targetDate),
    outcome: defaultOutcome(project, targetDate),
    handover: emptyHandover(),
    dependencies: {},
    approvals: {},
    itemMeta: {},
    history: [],
    scope: {},
  };
}

export interface NewProjectDeliveryInput {
  projectId: string;
  projectKey?: string;
  leadId: string;
  targetDate: string;
  template: ProjectTemplateId;
  brief?: string;
  budget?: BudgetState;
  today?: string;
}

export function initialDeliveryForNewProject(
  input: NewProjectDeliveryInput
): ProjectDeliveryState {
  const plan = buildTemplatePlan(input.template, input.targetDate, input.projectId);
  const stamp = new Date().toISOString();
  const milestones = plan.milestones.map((m, index) => ({
    ...m,
    id: `ms-${input.projectId}-${index}`,
  }));
  return {
    status: 'active',
    targetDate: input.targetDate,
    originalTargetDate: input.targetDate,
    targetChanges: [],
    budget: input.budget ?? defaultBudget(),
    risks: [],
    milestones,
    outcome: {
      ...plan.outcome,
      ownerId: input.leadId,
      observations: [],
    },
    handover: emptyHandover(),
    dependencies: {},
    approvals: {},
    itemMeta: {},
    history: [
      {
        id: `hist-${input.projectId}-created`,
        at: stamp,
        actorId: input.leadId,
        action: 'Project created',
        detail: `Started from ${input.template === 'blank' ? 'a blank project' : input.template + ' template'}.`,
      },
    ],
    scope: input.brief ? { brief: input.brief } : {},
    template: input.template,
  };
}
