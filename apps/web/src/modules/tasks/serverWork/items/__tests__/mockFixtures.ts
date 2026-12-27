import type { components } from '../../../../../api/schema.gen';

export type Schemas = components['schemas'];
export type WorkDetail = Schemas['WorkItemDetail'];

export const ORG_ID = '0193b2c4-0000-7000-8000-000000000001';
export const OWNER_ID = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90';
export const MEMBER_ID = '0193b2c4-1111-7111-8111-111111111111';
export const GUEST_ID = '0193b2c4-2222-7222-8222-222222222222';
export const PROJECT_1 = '0193b2c4-3333-7333-8333-333333333331';
export const PROJECT_2 = '0193b2c4-3333-7333-8333-333333333332';
export const PRODUCT_1 = '0193b2c4-4444-7444-8444-444444444441';
export const TEAM_1 = '0193b2c4-5555-7555-8555-555555555551';
export const EPIC_ID = '0193b2c4-6666-7666-8666-666666666661';
export const TASK_ID = '0193b2c4-6666-7666-8666-666666666662';
export const DONE_ID = '0193b2c4-6666-7666-8666-666666666663';
export const STANDALONE_ID = '0193b2c4-6666-7666-8666-666666666664';
export const CHECK_1 = '0193b2c4-7777-7777-8777-777777777771';
export const CHECK_2 = '0193b2c4-7777-7777-8777-777777777772';
export const HISTORY_1 = '0193b2c4-8888-7888-8888-888888888881';
export const COMMENT_1 = '0193b2c4-9999-7999-8999-999999999991';
export const T0 = '2026-12-10T08:30:00.000Z';

export function detailOf(
  id: string,
  key: string,
  overrides: Partial<WorkDetail>,
): WorkDetail {
  return {
    id,
    key,
    title: 'Work item',
    description: '',
    acceptance: '',
    typeKey: 'task',
    category: 'todo',
    priority: 'medium',
    projectId: PROJECT_1,
    teamId: TEAM_1,
    parentId: null,
    assigneeId: OWNER_ID,
    reporterId: OWNER_ID,
    startOn: null,
    dueOn: null,
    publishOn: null,
    publishedAt: null,
    labels: [],
    fieldValues: {},
    isArchived: false,
    isBlocked: false,
    hasRestrictedBlockers: false,
    childDoneCount: 0,
    childTotalCount: 0,
    productIds: [],
    featureIds: [],
    blockedByIds: [],
    blockingIds: [],
    relatedIds: [],
    duplicateOfId: null,
    childIds: [],
    watcherIds: [],
    checklist: [],
    productContributions: [],
    capabilities: {
      canEdit: true,
      canMove: true,
      canReparent: true,
      canTransition: true,
      canManageLinks: true,
      canComment: true,
      canPromoteChecklist: true,
    },
    version: 1,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}


export function createFixtures() {
  const directory: Schemas['DirectoryEntryResponse'][] = [
    { id: OWNER_ID, displayName: 'Alex Owner', email: 'alex@rantai.test', role: 'owner', teamIds: [TEAM_1], jobTitle: 'Product Lead' },
    { id: MEMBER_ID, displayName: 'Jordan Member', email: 'jordan@rantai.test', role: 'member', teamIds: [TEAM_1], jobTitle: 'Engineer' },
    { id: GUEST_ID, displayName: 'Taylor Guest', email: 'taylor@northstar.test', role: 'guest', teamIds: [], jobTitle: 'External' },
  ];
  const teamRows: Schemas['TeamResponse'][] = [
    {
      id: TEAM_1,
      handle: 'engineering',
      name: 'Engineering',
      description: 'Builds the product',
      leadId: OWNER_ID,
      autoSpace: false,
      defaultSpaceId: null,
      memberCount: 2,
      createdAt: T0,
      updatedAt: T0,
    },
  ];
  const projects: Schemas['WorkProject'][] = [
    { id: PROJECT_1, key: 'Q4L', name: 'Q4 Launch', description: 'Launch project', color: '#2563eb', visibility: 'company', leadId: OWNER_ID, memberIds: [OWNER_ID], state: 'active', version: 1, ownerTeamId: TEAM_1, targetOn: null, baselineTargetOn: null, budgetAccess: null },
    { id: PROJECT_2, key: 'WEB', name: 'Website', description: 'Site project', color: '#059669', visibility: 'private', leadId: OWNER_ID, memberIds: [OWNER_ID], state: 'active', version: 1, ownerTeamId: null, targetOn: null, baselineTargetOn: null, budgetAccess: null },
  ];
  const products: Schemas['WorkProduct'][] = [
    { id: PRODUCT_1, name: 'Achilles', visibility: 'company', ownerId: OWNER_ID, memberIds: [OWNER_ID], vision: 'One workspace', audience: 'Teams', version: 1, isArchived: false },
  ];
  const details = new Map<string, WorkDetail>();
  details.set(
    EPIC_ID,
    detailOf(EPIC_ID, 'WRK-1', {
      title: 'Launch campaign',
      typeKey: 'epic',
      category: 'in_progress',
      dueOn: '2026-12-24',
      productIds: [PRODUCT_1],
      watcherIds: [OWNER_ID],
    }),
  );
  details.set(
    TASK_ID,
    detailOf(TASK_ID, 'WRK-2', {
      title: 'Review onboarding copy',
      priority: 'high',
      parentId: EPIC_ID,
      assigneeId: MEMBER_ID,
      dueOn: '2026-12-20',
      labels: ['launch'],
      description: 'Check the onboarding flow.',
      acceptance: 'Copy approved by legal.',
      checklist: [
        { id: CHECK_1, itemId: TASK_ID, position: 0, text: 'Draft copy', isDone: false, promotedItemId: null, createdAt: T0, updatedAt: T0 },
        { id: CHECK_2, itemId: TASK_ID, position: 1, text: 'Review copy', isDone: true, promotedItemId: null, createdAt: T0, updatedAt: T0 },
      ],
      watcherIds: [OWNER_ID],
      productContributions: [{ productId: PRODUCT_1, reasons: ['project'] }],
    }),
  );
  details.set(
    DONE_ID,
    detailOf(DONE_ID, 'WRK-3', {
      title: 'Ship brief',
      category: 'done',
      parentId: EPIC_ID,
      assigneeId: OWNER_ID,
      dueOn: '2026-12-01',
      productContributions: [{ productId: PRODUCT_1, reasons: ['project'] }],
    }),
  );
  details.set(
    STANDALONE_ID,
    detailOf(STANDALONE_ID, 'WRK-4', {
      title: 'Personal follow-up',
      projectId: null,
      teamId: null,
      category: 'todo',
      dueOn: null,
      productContributions: [],
    }),
  );
  const comments = new Map<string, Schemas['WorkComment'][]>();
  comments.set(TASK_ID, [
    {
      id: COMMENT_1,
      itemId: TASK_ID,
      actorId: OWNER_ID,
      replyToId: null,
      body: 'Please double-check the pricing copy.',
      attachmentIds: [],
      mentionIds: [],
      createdAt: T0,
      updatedAt: T0,
    },
  ]);
  const history = new Map<string, Schemas['WorkHistoryEntry'][]>();
  history.set(TASK_ID, [
    {
      id: HISTORY_1,
      itemId: TASK_ID,
      actorId: OWNER_ID,
      event: 'created',
      version: 1,
      reason: null,
      commentId: null,
      createdAt: T0,
    },
  ]);
  return { directory, teamRows, projects, products, details, comments, history };
}
