import type { TaskItem, TaskProject } from '../../../../types/achilles';
import type { WorkTeams } from '../../workTeams/contract';
import type {
  Feature,
  Opportunity,
  ProductKey,
  ProductWorkspaceState,
  Release,
} from '../model/types';

export const KEY: ProductKey = 'product:ach';
export const OTHER: ProductKey = 'product:token';
export const TODAY = '2026-12-01';

export const user = (id = 'u1') => ({
  id,
  name: id === 'u1' ? 'Alex Morgan' : 'Jordan Lee',
  initials: 'AM',
  role: 'Product Manager',
  orgRole: 'owner' as const,
  departmentId: 'd1',
  departmentName: 'Product',
  email: `${id}@example.test`,
  timezone: 'UTC',
  workingHours: '',
  status: 'available' as const,
  avatarColor: '#4C8DFF',
});

export const task = (over: Partial<TaskItem> & { id: string }): TaskItem => ({
  key: over.id.toUpperCase(),
  title: `Task ${over.id}`,
  completed: false,
  status: 'todo',
  dueDate: '2026-12-10',
  bucket: 'upcoming',
  priority: 'medium',
  sourceType: 'personal',
  sourceLabel: '',
  sourceModule: 'tasks',
  assigneeId: 'u1',
  ...over,
});

export const project = (id: string, extra: Partial<TaskProject> = {}): TaskProject => ({
  id,
  key: id,
  name: `Project ${id}`,
  color: '#4C8DFF',
  description: '',
  leadId: 'u1',
  memberIds: ['u1'],
  visibility: 'company',
  status: 'active',
  ...extra,
});

export const p1 = project('Q4L', { key: 'Q4L', name: 'Q4 Launch' });
export const p2 = project('ENT', { key: 'ENT', name: 'Enterprise Pilot' });
export const pArchived = project('OLD', { key: 'OLD', name: 'Old project', status: 'archived' });

export const feature = (over: Partial<Feature> & { id: string; productKey: ProductKey; areaId: string }): Feature => ({
  name: over.id,
  summary: '',
  ownerId: 'u1',
  stage: 'Planned',
  dependsOn: [],
  documents: [],
  decisions: [],
  audit: [],
  ...over,
});

export const seedFeatures = (): Feature[] => [
  feature({ id: 'ach-work', productKey: KEY, areaId: 'prod', name: 'Work', stage: 'Live' }),
  feature({
    id: 'ach-task',
    productKey: KEY,
    areaId: 'prod',
    parentId: 'ach-work',
    name: 'Task management',
    stage: 'Live',
    dependsOn: ['ach-team'],
  }),
  feature({
    id: 'ach-team',
    productKey: KEY,
    areaId: 'prod',
    parentId: 'ach-work',
    name: 'Team management',
    stage: 'Beta',
  }),
  feature({
    id: 'ach-billing',
    productKey: KEY,
    areaId: 'billing',
    name: 'Annual billing',
    stage: 'Planned',
    dependsOn: ['ach-task'],
  }),
  feature({
    id: 'ach-old',
    productKey: KEY,
    areaId: 'billing',
    name: 'Legacy billing',
    stage: 'Retired',
  }),
];

export const makeState = (over: Partial<ProductWorkspaceState> = {}): ProductWorkspaceState => ({
  productKey: KEY,
  meta: {
    vision: 'One workspace',
    audience: 'Teams',
    goal: 'Upgrades',
    initiative: 'Growth',
    metricName: 'Conversion',
    base: 8,
    target: 12,
    unit: '%',
    reviewDate: '2027-01-14',
    ownerId: 'u1',
  },
  areas: [
    { id: 'prod', name: 'Productivity' },
    { id: 'billing', name: 'Billing' },
  ],
  features: seedFeatures(),
  directTaskIds: ['t2'],
  featureLinks: { t3: ['ach-task'], t4: ['ach-task'] },
  projectScopes: { Q4L: { mode: 'selected', itemIds: ['t2'] } },
  opportunities: [],
  releases: [],
  metrics: [],
  itemVersions: {},
  followUps: {},
  ...over,
});

export const makeTeams = (over: Partial<WorkTeams> = {}): WorkTeams => ({
  enabled: true,
  contexts: [
    { key: KEY, name: 'Achilles', canManage: true, archived: false },
    { key: OTHER, name: 'TokenHub', canManage: true, archived: false },
    { key: 'project:Q4L', name: 'Q4 Launch', canManage: true, archived: false },
  ],
  links: [],
  contributors: [],
  myTeams: [],
  pinnedIds: [],
  focus: null,
  page: null,
  setFocus: () => {},
  navigate: () => {},
  togglePin: () => {},
  work: () => [],
  involved: () => [],
  saveLink: () => null,
  removeLink: () => null,
  savePerson: () => null,
  removePerson: () => null,
  assign: () => null,
  createProduct: () => null,
  productProjects: (key) => (key === KEY ? ['Q4L', 'project:ENT'] : []),
  updateProductProjects: () => null,
  membershipConflict: () => false,
  ...over,
});

export const opportunity = (over: Partial<Opportunity> & { id: string }): Opportunity => ({
  productKey: KEY,
  title: `Feedback ${over.id}`,
  problem: 'Problem',
  source: 'Interview',
  ownerId: 'u1',
  priority: 'High',
  stage: 'Now',
  rank: 1,
  stageReason: '',
  featureIds: [],
  itemIds: [],
  projectIds: [],
  evidence: [],
  createdAt: TODAY,
  ...over,
});

export const release = (over: Partial<Release> & { id: string }): Release => ({
  productKey: KEY,
  name: over.id,
  ownerId: 'u1',
  plannedDate: '2026-12-15',
  notes: 'Notes',
  status: 'Planned',
  itemIds: [],
  version: 1,
  createdAt: TODAY,
  createdBy: 'u1',
  corrections: [],
  history: [{ id: `h-${over.id}`, at: TODAY, actorId: 'u1', text: `Planned ${over.id}` }],
  ...over,
});

