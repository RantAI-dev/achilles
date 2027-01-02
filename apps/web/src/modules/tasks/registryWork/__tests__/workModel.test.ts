import { describe, expect, test } from 'bun:test';
import {
  anchorForAction,
  applyOrderMove,
  reorderDisabledReason,
} from '../../manualOrder';
import { moveManualRank, sortByManualOrder, getManualRankOrder } from '../manualRankStore';
import type { DemoNotifyDraft } from '../../../../api/demoRuntimeTypes';
import type { TaskItem, TaskProject, Team, UserProfile } from '../../../../types/achilles';
import { workChangeError } from '../../../../lib/workHierarchy';
import { demoWorkMentionCandidates } from '../demoMentionCandidates';
import {
  notifyDemoWorkAssigned,
  notifyDemoWorkBulkAssigned,
  notifyDemoWorkCommented,
  notifyDemoWorkStatusChanged,
} from '../demoWorkNotify';
import { DEFAULT_FILTERS, type CustomWorkType, type SavedView } from '../types';
import {
  blockerCandidates,
  createSavedView,
  filterItems,
  groupItems,
  parentCandidates,
  precheckBulk,
  progressOf,
  readinessOf,
  sortItems,
  uniqueItems,
  validateCreateDraft,
} from '../workRules';
import { customTypeError, flowFor, isRepeatEligible, repeatBlockReason, stageLabel, typeInfo } from '../workflow';

const item = (id: string, over: Partial<TaskItem> = {}): TaskItem => ({
  id,
  key: id.toUpperCase(),
  title: `Work ${id}`,
  completed: false,
  status: 'todo',
  dueDate: '2026-12-10',
  bucket: 'upcoming',
  priority: 'medium',
  issueType: 'task',
  assigneeId: 'u1',
  reporterId: 'u1',
  sourceType: 'personal',
  sourceLabel: 'Personal',
  sourceModule: 'tasks',
  ...over,
});

const project = (id: string, over: Partial<TaskProject> = {}): TaskProject => ({
  id,
  key: id.toUpperCase(),
  name: `Project ${id}`,
  color: '#4C8DFF',
  description: '',
  leadId: 'u1',
  memberIds: ['u1'],
  visibility: 'company',
  status: 'active',
  ...over,
});

const user: UserProfile = {
  id: 'u1',
  name: 'Alex Morgan',
  initials: 'AM',
  role: 'Lead',
  orgRole: 'member',
  departmentId: 'd1',
  departmentName: 'Product',
  email: 'alex@example.com',
  timezone: 'UTC',
  workingHours: '9-5',
  status: 'available',
  avatarColor: '#4C8DFF',
};

const team: Team = {
  id: 't1',
  name: 'Engineering',
  handle: 'engineering',
  description: '',
  leadId: 'u1',
  memberIds: ['u1'],
};

const lookups = (over: Partial<Parameters<typeof filterItems>[2]> = {}) => ({
  projects: [project('p1'), project('p2', { status: 'archived' })],
  teams: [team],
  users: [user],
  customTypes: [] as CustomWorkType[],
  surface: { contexts: [], focus: null } as never,
  inContext: () => false,
  ...over,
});

describe('work registry model', () => {
  test('deduplicates by id and keeps child and epic rows once', () => {
    const rows = uniqueItems([item('a'), item('b', { issueType: 'epic' }), item('a', { title: 'copy' })]);
    expect(rows.map((row) => row.id)).toEqual(['a', 'b']);
    expect(rows[0]?.title).toBe('Work a');
  });

  test('hides archived projects by default and finds them with only archived', () => {
    const rows = [
      item('a', { projectId: 'p1' }),
      item('kit', { key: 'KIT-1', projectId: 'p2' }),
      item('none'),
    ];
    const lookup = lookups();
    expect(filterItems(rows, { ...DEFAULT_FILTERS }, lookup).map((r) => r.key)).toEqual(['A', 'NONE']);
    expect(filterItems(rows, { ...DEFAULT_FILTERS, archive: 'only' }, lookup).map((r) => r.key)).toEqual(['KIT-1']);
    expect(filterItems(rows, { ...DEFAULT_FILTERS, archive: 'include' }, lookup).map((r) => r.key)).toEqual(['A', 'KIT-1', 'NONE']);
  });

  test('filters AND across fields, OR-like special no values and focus intersection', () => {
    const rows = [
      item('a', { projectId: 'p1', teamId: 't1', priority: 'urgent', labels: ['release'] }),
      item('b', { teamId: 't1', priority: 'low', labels: ['design'] }),
      item('c', { projectId: 'p1' }),
    ];
    const lookup = lookups();
    expect(filterItems(rows, { ...DEFAULT_FILTERS, project: '__none__' }, lookup).map((r) => r.id)).toEqual(['b']);
    expect(filterItems(rows, { ...DEFAULT_FILTERS, team: 't1', priority: 'urgent' }, lookup).map((r) => r.id)).toEqual(['a']);
    expect(filterItems(rows, { ...DEFAULT_FILTERS, label: 'release' }, lookup).map((r) => r.id)).toEqual(['a']);
    const focused = lookups({
      surface: { contexts: [], focus: 'project:p1' } as never,
      inContext: (task, key) => key === 'project:p1' && task.projectId === 'p1',
    });
    expect(filterItems(rows, { ...DEFAULT_FILTERS, project: '__none__' }, focused)).toEqual([]);
    expect(filterItems(rows, { ...DEFAULT_FILTERS, q: 'design' }, lookup).map((r) => r.id)).toEqual(['b']);
  });

  test('sorts priority urgent to low and groups by team name', () => {
    const rows = [
      item('a', { priority: 'low', dueDate: '2026-12-11' }),
      item('b', { priority: 'urgent', dueDate: '2026-12-12' }),
      item('c', { priority: 'high', teamId: 't1', dueDate: '2026-12-09' }),
    ];
    expect(sortItems(rows, 'Priority').map((r) => r.id)).toEqual(['b', 'c', 'a']);
    expect(sortItems(rows, 'Due date').map((r) => r.id)).toEqual(['c', 'a', 'b']);
    const groups = groupItems(rows, 'Team', lookups());
    expect(groups.map((g) => g.label)).toEqual(['No team', 'Engineering']);
  });

  test('computes checklist promotion parent options cycle-safe and depth-safe', () => {
    const root = item('root', { issueType: 'epic', key: 'R-1' });
    const child = item('child', { parentId: 'root', key: 'R-2' });
    const leaf = item('leaf', { parentId: 'child', key: 'R-3', issueType: 'bug' });
    const other = item('other', { key: 'R-4' });
    const all = [root, child, leaf, other];
    const options = parentCandidates(leaf, all, [project('p1')]);
    expect(options.map((o) => o.id)).toEqual(['root', 'child', 'other']);
    expect(options.some((o) => o.id === 'leaf')).toBe(false);
    const withChild = [...all, item('descendant', { parentId: 'leaf' })];
    expect(parentCandidates(leaf, withChild, [project('p1')]).some((o) => o.id.includes('descendant'))).toBe(false);
    expect(workChangeError(all, leaf, { parentId: 'leaf' })).toBeTruthy();
    expect(workChangeError(withChild, leaf, { parentId: 'descendant' })).toBeTruthy();
    expect(progressOf(root, all)).toEqual({ done: 0, total: 1 });
    expect(readinessOf(leaf, all)).toBe('Ready');
  });

  test('workflow labels follow contextual and custom types and lock epic approval moves', () => {
    expect(stageLabel(item('x', { workType: 'Bug', status: 'in_review' }))).toBe('QA');
    expect(stageLabel(item('x', { workType: 'Content', status: 'in_review' }))).toBe('Scheduled');
    expect(flowFor(item('x', { workType: 'Proposal' }))[1]).toBe('Internal review');
    const custom: CustomWorkType = {
      name: 'Partnership',
      field: { label: 'Seats', type: 'number' },
      stages: ['Draft', 'Negotiating', 'Review', 'Signed'],
    };
    expect(stageLabel(item('x', { workType: 'Partnership', status: 'in_progress' }), [custom])).toBe('Negotiating');
    expect(typeInfo('Partnership', [custom]).custom?.field?.label).toBe('Seats');
    expect(customTypeError('Partnership', custom.stages, [custom])).toBeTruthy();
    expect(customTypeError('Partnership', custom.stages, [])).toBeNull();
  });

  test('validates create draft per type and parent rules', () => {
    const projects = [project('p1')];
    const parent = item('parent', { projectId: 'p1', completed: true, key: 'P-1' });
    const rows = [parent];
    const base = {
      title: 'New work',
      typeName: 'Task',
      projectId: 'p1',
      parentId: '',
      teamId: '',
      assigneeId: 'u1',
      priority: 'medium' as const,
      status: 'todo' as const,
      startDate: '',
      dueDate: '',
      notes: '',
      acceptance: '',
      labels: '',
      publishDate: '',
      channel: '',
      environment: '',
      severity: '',
      stepsToReproduce: '',
      account: '',
      seats: '',
      customValue: '',
      repeat: '' as const,
    };
    expect(validateCreateDraft(base, rows, projects, [])).toBeNull();
    expect(validateCreateDraft({ ...base, title: '   ' }, rows, projects, [])).toBeTruthy();
    expect(validateCreateDraft({ ...base, startDate: '2026-12-12', dueDate: '2026-12-10' }, rows, projects, [])).toBeTruthy();
    expect(validateCreateDraft({ ...base, parentId: 'parent' }, rows, projects, [])).toBeTruthy();
    expect(validateCreateDraft({ ...base, typeName: 'Bug' }, rows, projects, [])).toBeTruthy();
    expect(
      validateCreateDraft(
        { ...base, typeName: 'Bug', environment: 'Web', severity: 'Major' },
        rows,
        projects,
        [],
      ),
    ).toBeNull();
    expect(validateCreateDraft({ ...base, typeName: 'Content', channel: 'Email' }, rows, projects, [])).toBeTruthy();
    const custom: CustomWorkType = {
      name: 'Partnership',
      field: { label: 'Seats', type: 'number' },
      stages: ['Draft', 'Negotiating', 'Review', 'Signed'],
    };
    expect(validateCreateDraft({ ...base, typeName: 'Partnership' }, rows, projects, [custom])).toBeTruthy();
    expect(
      validateCreateDraft({ ...base, typeName: 'Partnership', customValue: '12' }, rows, projects, [custom]),
    ).toBeNull();
  });

  test('parent blocker options avoid cycles and bulk precheck rejects partial conflicts', () => {
    const a = item('a', { key: 'A-1' });
    const b = item('b', { key: 'B-1' });
    const rows = [a, b];
    expect(blockerCandidates(a, rows).map((row) => row.id)).toEqual(['b']);
    expect(precheckBulk([], { priority: 'high' }, rows, [], () => true)).toBeTruthy();
    expect(precheckBulk(['a', 'missing'], { priority: 'high' }, rows, [], () => true)).toBeTruthy();
    expect(precheckBulk(['a'], { priority: 'high' }, rows, [], () => false)).toBeTruthy();
    expect(precheckBulk(['a', 'b'], { priority: 'high' }, rows, [], () => true)).toBeNull();
    expect(precheckBulk(Array.from({ length: 101 }, (_, i) => `x${i}`), { priority: 'high' }, rows, [], () => true)).toBeTruthy();
  });

  test('repeat is limited to standalone tasks with a due date and saved views enforce unique names per owner', () => {
    const a = item('a', { dueDate: '2026-12-10' });
    const child = item('b', { dueDate: '2026-12-10', parentId: 'a' });
    expect(isRepeatEligible(a, [a, child])).toBe(false);
    expect(isRepeatEligible(a, [a])).toBe(true);
    expect(isRepeatEligible(item('c', { dueDate: '' }), [item('c', { dueDate: '' })])).toBe(false);
    // The reason shows on one line beside the field, so each case says it in a few words.
    expect(repeatBlockReason(a, [a, child])).toBe('Not with child work');
    expect(repeatBlockReason(child, [a, child])).toBe('Not for child work');
    expect(repeatBlockReason(item('c', { dueDate: '' }), [])).toBe('Needs a due date');
    expect(repeatBlockReason(item('d', { dueDate: '2026-12-10', issueType: 'story' }), [])).toBe('Tasks only');
    expect(repeatBlockReason(a, [a])).toBe(null);
    const views: SavedView[] = [];
    const data = {
      filters: { ...DEFAULT_FILTERS },
      sort: 'Due date' as const,
      group: '' as const,
      layout: 'List' as const,
      columns: { start: false, priority: false, points: false, labels: false, source: false, customFields: false },
    };
    const first = createSavedView(views, 'u1', '', 'Mine', data);
    expect(first.error).toBeNull();
    expect(createSavedView(first.views, 'u1', '', 'mine', data).error).toBe('Use a unique name.');
    expect(createSavedView(first.views, 'u2', '', 'Mine', data).error).toBeNull();
  });

  test('manual order helpers compute anchors, apply moves, and report disabled reasons', () => {
    expect(applyOrderMove(['a', 'b', 'c', 'd'], 'd', { beforeId: 'a' })).toEqual(['d', 'a', 'b', 'c']);
    expect(applyOrderMove(['a', 'b', 'c', 'd'], 'a', { afterId: 'c' })).toEqual(['b', 'c', 'a', 'd']);
    expect(anchorForAction(['a', 'b', 'c'], 'b', 'up')).toEqual({ beforeId: 'a' });
    expect(anchorForAction(['a', 'b', 'c'], 'b', 'down')).toEqual({ afterId: 'c' });
    expect(anchorForAction(['a', 'b', 'c'], 'c', 'top')).toEqual({ beforeId: 'a' });
    expect(anchorForAction(['a', 'b', 'c'], 'a', 'bottom')).toEqual({ afterId: 'c' });
    expect(anchorForAction(['a', 'b', 'c'], 'a', 'up')).toBeNull();
    expect(anchorForAction(['a', 'b', 'c'], 'c', 'down')).toBeNull();

    expect(reorderDisabledReason({ sort: 'Due date', hasFilter: false, canEdit: true })).toContain('Manual order');
    expect(reorderDisabledReason({ sort: 'Manual order', hasFilter: true, canEdit: true })).toContain('filter');
    expect(reorderDisabledReason({ sort: 'Manual order', hasFilter: false, canEdit: false })).toContain('permission');
    expect(reorderDisabledReason({ sort: 'Manual order', hasFilter: false, canEdit: true })).toBeNull();

    moveManualRank(['x1', 'x2', 'x3'], 'x3', { beforeId: 'x1' });
    const sorted = sortByManualOrder(
      [{ id: 'x1' }, { id: 'x2' }, { id: 'x3' }, { id: 'x4' }],
      getManualRankOrder(),
    );
    expect(sorted.map((row) => row.id)).toEqual(['x3', 'x1', 'x2', 'x4']);
  });
});

describe('demo work mention candidates and notifications', () => {
  const owner: UserProfile = {
    id: 'u-owner',
    name: 'Alex Owner',
    email: 'alex@acme.test',
    role: 'Owner',
    orgRole: 'owner',
    department: 'Product',
    avatarInitials: 'AO',
    avatarColor: '#111',
    status: 'online',
  };
  const member: UserProfile = { ...owner, id: 'u-member', name: 'Jordan Member', orgRole: 'member' };
  const other: UserProfile = { ...owner, id: 'u-other', name: 'Sam Other', orgRole: 'member' };
  const guest: UserProfile = { ...owner, id: 'u-guest', name: 'Taylor Guest', orgRole: 'guest' };
  const allUsers = [owner, member, other, guest];
  const companyProj = project('p-co', { visibility: 'company', leadId: owner.id, memberIds: [owner.id, member.id] });
  const privateProj = project('p-priv', { visibility: 'private', leadId: owner.id, memberIds: [owner.id] });
  const allProjects = [companyProj, privateProj];

  test('mention candidates exclude caller, enforce visibility and apply the guest rule', () => {
    const companyItem = item('w-1', {
      projectId: companyProj.id,
      assigneeId: member.id,
      reporterId: owner.id,
      watcherIds: [guest.id],
    });
    const privateItem = item('w-2', { projectId: privateProj.id, assigneeId: owner.id, reporterId: owner.id });

    // Owner on company item sees Jordan and Sam (not self; guest cannot view company project unless member).
    const forOwner = demoWorkMentionCandidates(companyItem, owner, allUsers, allProjects, [], '');
    expect(forOwner.map((p) => p.id)).toEqual([member.id, other.id]);

    // Private project item: member/other/guest cannot see it, so owner gets no candidates.
    expect(demoWorkMentionCandidates(privateItem, owner, allUsers, allProjects, [], '')).toEqual([]);

    // Callers who cannot see an item receive no candidates (e.g. guest on a company project or outsider on private).
    const companySharedProj = project('p-co-guest', {
      visibility: 'company',
      leadId: owner.id,
      memberIds: [owner.id, guest.id],
    });
    const companySharedItem = item('w-3', {
      projectId: companySharedProj.id,
      assigneeId: member.id,
      reporterId: owner.id,
      watcherIds: [],
      comments: [],
    });
    expect(demoWorkMentionCandidates(companySharedItem, guest, allUsers, [companySharedProj], [], '')).toEqual([]);
    expect(demoWorkMentionCandidates(privateItem, member, allUsers, allProjects, [], '')).toEqual([]);

    // Guest caller who CAN see a team project only sees assignee, reporter, watchers and commenters (never Sam Other).
    const teamProj = project('p-team', {
      visibility: 'team',
      leadId: owner.id,
      memberIds: [owner.id, member.id, other.id, guest.id],
    });
    const teamItem = item('w-4', {
      projectId: teamProj.id,
      assigneeId: member.id,
      reporterId: owner.id,
      watcherIds: [],
      comments: [],
    });
    const forGuest = demoWorkMentionCandidates(teamItem, guest, allUsers, [teamProj], [], '');
    expect(forGuest.map((p) => p.id).sort()).toEqual([owner.id, member.id].sort());
  });

  test('demo notifications respect visibility, exclude actor, deduplicate (mention wins) and gate on route', () => {
    const sent: DemoNotifyDraft[] = [];
    const baseCtx = {
      actorId: owner.id,
      users: allUsers,
      projects: allProjects,
      teams: [] as Team[],
      route: () => 'demo' as const,
      notifyDemo: (d: DemoNotifyDraft) => sent.push(d),
    };
    const work = item('w-1', {
      key: 'WRK-1',
      title: 'Ship release',
      projectId: companyProj.id,
      assigneeId: member.id,
      reporterId: owner.id,
      watcherIds: [other.id, guest.id],
      status: 'todo',
    });

    // Assigning to someone else notifies them; assigning to self notifies nobody.
    notifyDemoWorkAssigned(baseCtx, work, member.id);
    notifyDemoWorkAssigned(baseCtx, work, owner.id);
    expect(sent).toMatchObject([
      {
        recipientId: member.id,
        kind: 'work_assigned',
        source: 'work',
        actorId: owner.id,
        target: { type: 'work_item', id: 'w-1', parentId: null },
        preview: 'WRK-1 Ship release',
        groupKey: 'assigned:w-1',
        once: false,
      },
    ]);
    expect(typeof sent[0]!.groupSeq).toBe('number');

    // Comment mentioning assignee sends work_mention to assignee and work_comment to watcher (not actor, not invisible guest).
    sent.length = 0;
    notifyDemoWorkCommented(baseCtx, work, 'Ready @Jordan Member', [member.id, member.id, owner.id, guest.id], 'cmt-1');
    expect(sent).toMatchObject([
      {
        recipientId: member.id,
        kind: 'work_mention',
        source: 'work',
        actorId: owner.id,
        target: { type: 'work_item', id: 'w-1', parentId: null },
        preview: 'WRK-1: Ready @Jordan Member',
        groupKey: 'mention:cmt-1',
        groupSeq: null,
        once: true,
      },
      {
        recipientId: other.id,
        kind: 'work_comment',
        source: 'work',
        actorId: owner.id,
        target: { type: 'work_item', id: 'w-1', parentId: null },
        preview: 'WRK-1: Ready @Jordan Member',
        groupKey: 'comment:w-1',
        once: false,
      },
    ]);
    expect(typeof sent[1]!.groupSeq).toBe('number');

    // Status change notifies assignee and visible watchers, never actor or invisible guest.
    sent.length = 0;
    notifyDemoWorkStatusChanged(baseCtx, work, 'in_progress');
    expect(sent.map((n) => ({ recipientId: n.recipientId, kind: n.kind, source: n.source, groupKey: n.groupKey, preview: n.preview }))).toEqual([
      { recipientId: member.id, kind: 'work_status', source: 'work', groupKey: 'status:w-1', preview: 'WRK-1 Ship release: In progress' },
      { recipientId: other.id, kind: 'work_status', source: 'work', groupKey: 'status:w-1', preview: 'WRK-1 Ship release: In progress' },
    ]);

    // Bulk assign sends one notification per recipient ("... and N more") and skips archived items.
    sent.length = 0;
    const archivedProj = project('p-arch', { status: 'archived', visibility: 'company', leadId: owner.id });
    const bulkA = item('w-a', { key: 'WRK-10', title: 'Alpha', projectId: companyProj.id, assigneeId: member.id });
    const bulkB = item('w-b', { key: 'WRK-11', title: 'Beta', projectId: companyProj.id, assigneeId: member.id });
    const bulkArchived = item('w-c', { key: 'WRK-12', title: 'Old', projectId: archivedProj.id, assigneeId: member.id });
    notifyDemoWorkBulkAssigned(
      { ...baseCtx, projects: [...allProjects, archivedProj] },
      [bulkA, bulkB, bulkArchived],
    );
    expect(sent).toMatchObject([
      {
        recipientId: member.id,
        kind: 'work_assigned',
        source: 'work',
        actorId: owner.id,
        target: { type: 'work_item', id: 'w-a', parentId: null },
        preview: 'WRK-10 Alpha and 1 more',
        groupKey: 'assigned:w-a',
        once: false,
      },
    ]);

    // Gated on notifications route: when routed to api, nothing is written.
    sent.length = 0;
    notifyDemoWorkAssigned({ ...baseCtx, route: () => 'api' }, work, member.id);
    expect(sent).toEqual([]);
  });

  test('reorderDisabledReason reports exact reasons for grouping, paging, subsets, archived projects and column sort', () => {
    expect(
      reorderDisabledReason({ sort: 'Manual order', hasFilter: false, canEdit: true, isGrouped: true }),
    ).toBe('Turn off grouping to reorder work.');
    expect(
      reorderDisabledReason({ sort: 'Manual order', hasFilter: false, canEdit: true, hasMorePages: true }),
    ).toBe('Load all work items before reordering.');
    expect(
      reorderDisabledReason({ sort: 'Manual order', hasFilter: false, canEdit: true, isSubsetView: true }),
    ).toBe('Open the full project or work list to reorder work.');
    expect(
      reorderDisabledReason({ sort: 'Manual order', hasFilter: false, canEdit: true, isArchivedProject: true }),
    ).toBe('Archived project is read-only.');
    expect(
      reorderDisabledReason({ sort: 'Manual order', hasFilter: false, canEdit: true, hasColumnSort: true }),
    ).toBe('Clear column sort to reorder work.');
    expect(
      reorderDisabledReason({ sort: 'Manual order', hasFilter: true, canEdit: true }),
    ).toBe('Clear filters to reorder work.');
  });
});
