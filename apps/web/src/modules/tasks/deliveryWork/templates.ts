import { addCalendarDays } from './dates';
import type { Milestone, ProjectTemplateId, TemplatePlan, TemplateTaskSpec } from './types';

export const TEMPLATE_OPTIONS: ReadonlyArray<{ value: ProjectTemplateId; label: string }> = [
  { value: 'blank', label: 'Blank' },
  { value: 'campaign', label: 'Campaign' },
  { value: 'onboarding', label: 'Client onboarding' },
  { value: 'product', label: 'Product delivery' },
];

export const TEMPLATE_LABELS: Record<ProjectTemplateId, string> = {
  blank: 'Blank',
  campaign: 'Campaign',
  onboarding: 'Client onboarding',
  product: 'Product delivery',
};

function spec(
  projectId: string,
  specId: string,
  title: string,
  teamSpec: string,
  dueDate: string,
  extra: Partial<TemplateTaskSpec> = {}
): TemplateTaskSpec {
  return {
    specId,
    projectId,
    title,
    teamSpec,
    dueDate,
    startDate: dueDate,
    priority: 'medium',
    status: 'todo',
    ...extra,
  };
}

function milestone(title: string, date: string, required = false): Omit<Milestone, 'id'> {
  return { title, date, done: false, required };
}

export function buildTemplatePlan(
  template: ProjectTemplateId,
  targetDate: string,
  projectId: string
): TemplatePlan {
  if (template === 'campaign') {
    const briefDue = addCalendarDays(targetDate, -5);
    const reviewDue = addCalendarDays(targetDate, -2);
    const publishDue = addCalendarDays(targetDate, -1);
    const specs: TemplateTaskSpec[] = [
      spec(projectId, 'epic', 'Campaign production', 'Marketing', targetDate, {
        issueType: 'epic',
        status: 'in_progress',
      }),
      spec(projectId, 'brief', 'Prepare campaign brief', 'Marketing', briefDue, {
        parentSpecId: 'epic',
        role: 'brief',
      }),
      spec(projectId, 'artwork', 'Design campaign artwork', 'Design', reviewDue, {
        parentSpecId: 'epic',
        role: 'artwork',
      }),
      spec(projectId, 'budget', 'Approve campaign budget', 'Finance', reviewDue, {
        parentSpecId: 'epic',
        role: 'approval',
        labels: ['approval'],
        status: 'in_review',
      }),
      spec(projectId, 'copy', 'Approve invitation copy', 'Legal', reviewDue, {
        parentSpecId: 'epic',
        role: 'approval',
        labels: ['approval'],
        status: 'in_review',
      }),
      spec(projectId, 'publish', 'Publish campaign invitation', 'Marketing', publishDue, {
        parentSpecId: 'epic',
        role: 'publish',
        labels: ['content', 'publication'],
        publishDate: targetDate,
      }),
    ];
    return {
      specs,
      dependencies: {
        artwork: ['brief'],
        publish: ['artwork', 'budget', 'copy'],
      },
      approvalSpecIds: ['budget', 'copy'],
      milestones: [
        milestone('Brief ready', briefDue),
        milestone('Final review', addCalendarDays(targetDate, -1)),
      ],
      outcome: {
        label: 'Demo requests',
        unit: 'count',
        baseline: 0,
        target: 20,
        actual: null,
        reviewDate: addCalendarDays(targetDate, 7),
        source: '',
        learning: '',
      },
    };
  }

  if (template === 'onboarding') {
    return {
      specs: [
        spec(projectId, 'scope', 'Confirm client scope', 'Business', targetDate),
        spec(projectId, 'kickoff', 'Schedule kickoff', 'Operations', targetDate),
      ],
      dependencies: {},
      approvalSpecIds: [],
      milestones: [
        milestone('Scope agreed', addCalendarDays(targetDate, -5)),
        milestone('Kickoff scheduled', addCalendarDays(targetDate, -1)),
      ],
      outcome: {
        label: 'Onboarding completed',
        unit: 'count',
        baseline: 0,
        target: 1,
        actual: null,
        reviewDate: addCalendarDays(targetDate, 7),
        source: '',
        learning: '',
      },
    };
  }

  if (template === 'product') {
    return {
      specs: [
        spec(projectId, 'criteria', 'Agree on success criteria', 'Product', targetDate),
        spec(projectId, 'release', 'Prepare release', 'Engineering', targetDate),
        spec(projectId, 'announce', 'Plan announcement', 'Marketing', targetDate),
      ],
      dependencies: {},
      approvalSpecIds: [],
      milestones: [
        milestone('Success criteria agreed', addCalendarDays(targetDate, -5)),
        milestone('Release ready', addCalendarDays(targetDate, -1)),
      ],
      outcome: {
        label: '',
        unit: 'count',
        baseline: 0,
        target: 1,
        actual: null,
        reviewDate: addCalendarDays(targetDate, 7),
        source: '',
        learning: '',
      },
    };
  }

  return {
    specs: [],
    dependencies: {},
    approvalSpecIds: [],
    milestones: [],
    outcome: {
      label: '',
      unit: 'count',
      baseline: 0,
      target: 1,
      actual: null,
      reviewDate: addCalendarDays(targetDate, 7),
      source: '',
      learning: '',
    },
  };
}
