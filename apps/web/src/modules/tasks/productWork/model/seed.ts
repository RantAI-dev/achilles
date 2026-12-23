import { WORKSPACE_TODAY_ISO } from '../../../../lib/taskDates';
import type { TaskItem, TaskProject, UserProfile } from '../../../../types/achilles';
import type {
  Area,
  Feature,
  FeatureStage,
  Opportunity,
  ProductContextScope,
  ProductKey,
  ProductMeta,
  ProductWorkspaceState,
} from './types';
import { productIdOf } from './types';
import { normalizeText } from './util';
import { countOf } from '../../serverWork/items/labels';

interface SeedFeatureSpec {
  suffix: string;
  areaId: string;
  parentSuffix?: string;
  name: string;
  summary: string;
  stage: FeatureStage;
  dependsOn?: string[];
}

function prefixOf(key: ProductKey): string {
  return productIdOf(key).replace(/[^a-zA-Z0-9_-]/g, '');
}

function featureId(key: ProductKey, suffix: string): string {
  return `${prefixOf(key)}-${suffix}`;
}

function seedFeatures(
  key: ProductKey,
  specs: SeedFeatureSpec[],
  ownerId: string,
  today: string
): Feature[] {
  return specs.map((spec) => ({
    id: featureId(key, spec.suffix),
    productKey: key,
    areaId: spec.areaId,
    parentId: spec.parentSuffix ? featureId(key, spec.parentSuffix) : undefined,
    name: spec.name,
    summary: spec.summary,
    ownerId,
    stage: spec.stage,
    dependsOn: (spec.dependsOn ?? []).map((suffix) => featureId(key, suffix)),
    documents: [],
    decisions: [],
    audit: [
      {
        id: `seed-audit-${prefixOf(key)}-${spec.suffix}`,
        at: today,
        actorId: ownerId,
        text: `Created as ${spec.stage}`,
      },
    ],
  }));
}

function seedOpportunity(
  key: ProductKey,
  project: TaskProject,
  items: TaskItem[],
  ownerId: string,
  feature: string,
  today: string
): Opportunity {
  const required = items.slice(0, 2).map((item) => item.id);
  const sourceLabel =
    items.find((item) => item.sourceLabel?.trim())?.sourceLabel?.trim() ?? project.name;
  return {
    id: `seed-opp-${prefixOf(key)}`,
    productKey: key,
    title: key.includes('token') ? 'Pilot sign-in readiness' : 'Launch readiness visibility',
    problem: project.description || 'Teams need one clear view of readiness across work.',
    source: sourceLabel,
    ownerId,
    priority: key.includes('token') ? 'Medium' : 'High',
    stage: key.includes('token') ? 'Next' : 'Now',
    rank: 1,
    stageReason: 'Seeded from visible work in this demo session.',
    featureIds: [featureId(key, feature)],
    itemIds: required,
    projectIds: [project.id],
    evidence: [
      {
        id: `seed-evidence-${prefixOf(key)}`,
        sourceKind: 'source',
        sourceId: `${project.key}-${prefixOf(key)}`,
        quote: `${sourceLabel} lists ${countOf(items.length, 'visible work item')} for ${project.name}.`,
        sender: sourceLabel,
        recordedAt: today,
      },
    ],
    createdAt: today,
  };
}

function projectByKeyOrName(projects: TaskProject[], key: string, name: RegExp): TaskProject | undefined {
  return projects.find(
    (project) =>
      project.key.toUpperCase() === key.toUpperCase() ||
      (name.test(project.name) && project.status !== 'archived')
  );
}

export function createSeedProductState(scope: ProductContextScope): ProductWorkspaceState {
  const { context, users, items, projects } = scope;
  const key = context.key;
  const name = normalizeText(context.name);
  const id = normalizeText(productIdOf(key));
  const isToken = name.includes('tokenhub') || id.includes('token');
  const isAchilles = !isToken && (name.includes('achilles') || id === 'ach' || id.includes('achilles'));
  const today = WORKSPACE_TODAY_ISO;
  const ownerId = users[0]?.id ?? '';
  const areas: Area[] = isAchilles
    ? [
        { id: 'prod', name: 'Productivity' },
        { id: 'billing', name: 'Billing' },
        { id: 'admin', name: 'Administration' },
      ]
    : isToken
      ? [{ id: 'platform', name: 'Developer platform' }]
      : [{ id: 'general', name: 'General' }];

  const meta: ProductMeta = isAchilles
    ? {
        vision: 'Help teams plan, ship and learn in one workspace.',
        audience: 'Cross-functional teams',
        goal: 'Increase paid upgrades',
        initiative: 'Self-serve growth',
        metricName: 'Trial-to-paid conversion',
        base: 8,
        target: 12,
        unit: '%',
        reviewDate: '2027-01-14',
        ownerId,
      }
    : isToken
      ? {
          vision: 'Give developers one place to manage AI usage.',
          audience: 'Platform engineers',
          goal: 'Reduce setup time',
          initiative: 'Developer onboarding',
          metricName: 'Minutes to first request',
          base: 20,
          target: 5,
          unit: 'minutes',
          reviewDate: '2027-01-31',
          ownerId,
        }
      : {
          vision: '',
          audience: '',
          goal: '',
          initiative: '',
          metricName: '',
          base: 0,
          target: 100,
          unit: '%',
          reviewDate: '',
          ownerId,
        };

  const featureSpecs: SeedFeatureSpec[] = isAchilles
    ? [
        {
          suffix: 'work',
          areaId: 'prod',
          name: 'Work',
          summary: 'Coordinate delivery across departments.',
          stage: 'Live',
        },
        {
          suffix: 'task',
          areaId: 'prod',
          parentSuffix: 'work',
          name: 'Task management',
          summary: 'Turn requests into assigned work and close the loop with the requester.',
          stage: 'Live',
          dependsOn: ['team'],
        },
        {
          suffix: 'project',
          areaId: 'prod',
          parentSuffix: 'work',
          name: 'Project management',
          summary: 'Plan cross-team milestones and track delivery risk.',
          stage: 'Beta',
          dependsOn: ['task'],
        },
        {
          suffix: 'team',
          areaId: 'prod',
          parentSuffix: 'work',
          name: 'Team management',
          summary: 'Create a team on demand and configure its workflow.',
          stage: 'Beta',
        },
        {
          suffix: 'calendar',
          areaId: 'prod',
          name: 'Calendar',
          summary: 'Reserve time and coordinate deadlines.',
          stage: 'Live',
        },
        {
          suffix: 'billing',
          areaId: 'billing',
          name: 'Annual billing',
          summary: 'Buy a yearly plan and manage renewals.',
          stage: 'Beta',
          dependsOn: ['sso'],
        },
        {
          suffix: 'sso',
          areaId: 'admin',
          name: 'Single sign-on',
          summary: 'Let enterprise users sign in through an identity provider.',
          stage: 'Planned',
        },
      ]
    : isToken
      ? [
          {
            suffix: 'auth',
            areaId: 'platform',
            name: 'Developer sign-in',
            summary: 'Use one account for the console and API access.',
            stage: 'Beta',
          },
          {
            suffix: 'usage',
            areaId: 'platform',
            name: 'Usage alerts',
            summary: 'Warn account owners about spend limits.',
            stage: 'Planned',
          },
        ]
      : [];

  const features = seedFeatures(key, featureSpecs, ownerId, today);
  if (isAchilles) {
    const taskFeature = features.find((feature) => feature.name === 'Task management');
    if (taskFeature) {
      taskFeature.documents = [
        {
          id: `seed-doc-${prefixOf(key)}-task`,
          title: 'Task management specification',
          reference:
            'Every work item keeps its identity across views. The assignee can open child work directly in My work.',
          addedBy: ownerId,
          addedAt: today,
        },
      ];
      taskFeature.decisions = [
        {
          id: `seed-decision-${prefixOf(key)}-task`,
          title: 'Keep type when changing parent',
          reason: 'A defect stays a bug when attached to a story so QA can find it by type.',
          actorId: ownerId,
          at: today,
        },
      ];
    }
  }

  const featureLinks: Record<string, string[]> = {};
  const opportunities: Opportunity[] = [];
  if (isAchilles) {
    const q4 = projectByKeyOrName(projects, 'Q4L', /q4 launch/i);
    const linkedItems = q4
      ? items.filter(
          (item) =>
            item.projectId === q4.id &&
            item.issueType !== 'epic' &&
            item.status !== 'triage'
        )
      : [];
    const taskFeatureId = featureId(key, 'task');
    for (const item of linkedItems) featureLinks[item.id] = [taskFeatureId];
    if (q4 && linkedItems.length) {
      opportunities.push(
        seedOpportunity(key, q4, linkedItems, ownerId, 'project', today)
      );
    }
  }
  if (isToken) {
    const ent = projectByKeyOrName(projects, 'ENT', /enterprise pilot/i);
    const linkedItems = ent
      ? items.filter((item) => item.projectId === ent.id && item.issueType !== 'epic')
      : [];
    const authFeatureId = featureId(key, 'auth');
    for (const item of linkedItems) featureLinks[item.id] = [authFeatureId];
    if (ent && linkedItems.length) {
      opportunities.push(seedOpportunity(key, ent, linkedItems, ownerId, 'auth', today));
    }
  }

  return {
    productKey: key,
    meta,
    areas,
    features,
    directTaskIds: [],
    featureLinks,
    projectScopes: {},
    opportunities,
    releases: [],
    metrics: [],
    itemVersions: {},
    followUps: {},
  };
}

export function seedIds(key: ProductKey): { feature: (suffix: string) => string } {
  return { feature: (suffix: string) => featureId(key, suffix) };
}

export function seedUserLabel(users: UserProfile[], id: string): string {
  return users.find((user) => user.id === id)?.name ?? 'Unassigned';
}
