import { afterEach, describe, expect, it } from 'bun:test';
import { INITIAL_TEAMS, SEED_PROJECTS, SEED_USERS } from '../../../../data/seedData';
import { resetAllStores } from '../../../../store/resetRegistry';
import type { TaskItem, TaskProject, UserProfile } from '../../../../types/achilles';
import {
  collectSourceBacklinks,
  createWorkFromSource,
  linkWorkToSource,
} from '../sourceOperations';
import { chatMessageRef, makeChatSource, makeMeetingActionSource } from '../sourceRefs';
import type { ItemResourceLink, ResourceRef } from '../../connectedWork/types';
import type { WorkSource } from '../types';

const ALEX = SEED_USERS[0] as UserProfile;
const Q4L = SEED_PROJECTS.find((p) => p.key === 'Q4L') as TaskProject;

function task(over: Partial<TaskItem> & { id: string; title: string }): TaskItem {
  return {
    key: over.id.toUpperCase(),
    completed: false,
    status: 'todo',
    dueDate: '2026-12-10',
    bucket: 'upcoming',
    priority: 'medium',
    sourceType: 'personal',
    sourceLabel: 'Personal',
    sourceModule: 'tasks',
    assigneeId: ALEX.id,
    reporterId: ALEX.id,
    projectId: Q4L.id,
    ...over,
  } as TaskItem;
}

const chatSource = makeChatSource(
  { id: 'conv-1', kind: 'channel', name: 'Product Team' },
  'msg-1'
);

function makeApp(over: Partial<Record<string, unknown>> = {}) {
  const calls: Array<Record<string, unknown>> = [];
  const app = {
    currentUser: ALEX,
    organization: { id: 'org-1' },
    isDemoMode: true,
    tasks: [task({ id: 't1', title: 'Existing work', projectId: Q4L.id })],
    projects: SEED_PROJECTS.map((project) => ({ ...project, memberIds: [...project.memberIds] })),
    teams: INITIAL_TEAMS.map((team) => ({ ...team, memberIds: [...team.memberIds] })),
    users: SEED_USERS.map((user) => ({ ...user })),
    addTask(input: Record<string, unknown>) {
      calls.push(input);
      const id = `created-${calls.length}`;
      app.tasks = [
        task({
          id,
          title: String(input.title),
          projectId: input.projectId as string | undefined,
          assigneeId: String(input.assigneeId),
          reporterId: String(input.reporterId),
          sourceType: (input.sourceType as TaskItem['sourceType']) ?? 'personal',
          sourceLabel: String(input.sourceLabel ?? ''),
          sourceModule: (input.sourceModule as TaskItem['sourceModule']) ?? 'tasks',
          sourceEntityId: input.sourceEntityId as string | undefined,
        }),
        ...app.tasks,
      ];
      return id;
    },
    ...over,
  };
  return { app, calls };
}

afterEach(() => resetAllStores());

describe('source Work operations', () => {
  it('creates a linked task with the source part, no copied body, and dedups the source event', () => {
    const { app, calls } = makeApp();
    const draft = {
      title: '  Prepare launch visuals  ',
      projectId: null,
      assigneeId: ALEX.id,
      dueDate: null,
      priority: 'medium' as const,
    };
    const first = createWorkFromSource(app as never, chatSource, draft, { available: true });
    expect(first.ok).toBe(true);
    expect(first.itemId).toBe('created-1');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      title: 'Prepare launch visuals',
      sourceType: 'chat',
      sourceModule: 'chat',
      sourceEntityId: 'conv-1',
      reporterId: ALEX.id,
      assigneeId: ALEX.id,
    });
    expect('notes' in calls[0]).toBe(false);
    expect(calls[0].sourceLabel).toBe('Chat · #Product Team');
    expect(Object.prototype.hasOwnProperty.call(calls[0], 'projectId')).toBe(true);
    expect(calls[0].projectId).toBeUndefined();

    const second = createWorkFromSource(app as never, chatSource, draft, { available: true });
    expect(second).toMatchObject({ ok: true, itemId: 'created-1', existing: true });
    expect(calls).toHaveLength(1);
    const rows = collectSourceBacklinks(app as never, [], chatSource);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      relation: 'origin',
      canUnlink: false,
    });
    expect(rows[0].item.id).toBe('created-1');
  });

  it('dedups to the origin task even for another action source part', () => {
    const { app, calls } = makeApp();
    const meetingA = makeMeetingActionSource('mtg-1', 'Weekly sync', 'act-a');
    const meetingB = makeMeetingActionSource('mtg-1', 'Weekly sync', 'act-b');
    const draft = {
      title: 'Action A',
      projectId: null,
      assigneeId: ALEX.id,
      dueDate: null,
      priority: 'medium' as const,
    };
    expect(createWorkFromSource(app as never, meetingA, draft, { available: true }).ok).toBe(true);
    expect(createWorkFromSource(app as never, meetingB, { ...draft, title: 'Action B' }, { available: true }).ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(collectSourceBacklinks(app as never, [], meetingA)).toHaveLength(1);
    expect(collectSourceBacklinks(app as never, [], meetingB)).toHaveLength(1);
  });

  it('refuses an origin that the current actor cannot read without leaking its metadata', () => {
    const { app, calls } = makeApp();
    const source = makeMeetingActionSource('mtg-1', 'Secret board sync', 'act-1');
    expect(
      createWorkFromSource(
        app as never,
        source,
        { title: 'Private item', projectId: null, assigneeId: ALEX.id, dueDate: null, priority: 'medium' },
        { available: true }
      ).ok
    ).toBe(true);
    // A different member cannot read this personal item.
    const member = SEED_USERS.find((u) => u.orgRole === 'member') ?? { ...ALEX, orgRole: 'member' as const };
    app.currentUser = member;
    const hidden = createWorkFromSource(
      app as never,
      source,
      { title: 'Duplicate attempt', projectId: null, assigneeId: member.id, dueDate: null, priority: 'medium' },
      { available: true }
    );
    expect(hidden.ok).toBe(false);
    expect(hidden.error).toContain('cannot open');
    expect(hidden.error).not.toContain('Private item');
    expect(calls).toHaveLength(1);
  });

  it('links existing visible editable work as a reference, dedups and filters hidden links', () => {
    const { app } = makeApp();
    const links: ItemResourceLink[] = [];
    const addLink = (itemId: string, ref: ResourceRef) => {
      if (links.some((link) => link.itemId === itemId && link.source.resourceId === ref.resourceId)) {
        return 'This resource is already linked to the item.';
      }
      links.push({
        id: `link-${links.length + 1}`,
        itemId,
        relation: 'reference',
        source: ref,
        createdAt: '2026-12-10T08:00:00.000Z',
      });
      return null;
    };
    const source: WorkSource = chatSource;
    const first = linkWorkToSource(
      app as never,
      { itemLinks: links },
      source,
      't1',
      addLink,
      { available: true }
    );
    expect(first).toEqual({ ok: true });
    expect(links).toHaveLength(1);
    expect(links[0].source).toEqual(chatMessageRef('conv-1', 'msg-1'));
    expect(links[0].source.partType).toBe('message');
    expect(links[0].source.partId).toBe('msg-1');

    const second = linkWorkToSource(
      app as never,
      { itemLinks: links },
      source,
      't1',
      addLink,
      { available: true }
    );
    expect(second).toMatchObject({ ok: true, existing: true });
    expect(links).toHaveLength(1);

    const rows = collectSourceBacklinks(app as never, links, source);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ relation: 'reference', linkId: 'link-1', canUnlink: true });

    // Hide the linked task by making its project inaccessible: no row, no count, no title.
    app.projects = app.projects.map((project) =>
      project.id === Q4L.id
        ? { ...project, visibility: 'private', memberIds: [], leadId: 'someone-else' }
        : project
    );
    expect(collectSourceBacklinks(app as never, links, source)).toHaveLength(0);
    const worker = SEED_USERS.find((u) => u.orgRole === 'member') ?? { ...ALEX, orgRole: 'member' as const };
    app.currentUser = worker;
    expect(linkWorkToSource(app as never, { itemLinks: links }, source, 't1', addLink, { available: true }).ok).toBe(false);
  });

  it('does not simulate server writes when capture endpoints are unavailable', () => {
    const { app, calls } = makeApp({ isDemoMode: false });
    const result = createWorkFromSource(
      app as never,
      chatSource,
      { title: 'Cek harga', projectId: null, assigneeId: ALEX.id, dueDate: null, priority: 'medium' },
      { available: false }
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain('server');
    expect(calls).toHaveLength(0);
  });

  it('builds part-specific refs for chat messages and meeting action items', () => {
    expect(chatMessageRef('c', 'm')).toEqual({
      sourceModule: 'chat',
      resourceType: 'channel',
      resourceId: 'c',
      partType: 'message',
      partId: 'm',
      revisionId: null,
    });
    const source = makeMeetingActionSource('mtg', 'Sync', 'act');
    expect(source.ref).toEqual({
      sourceModule: 'meetings',
      resourceType: 'meeting',
      resourceId: 'mtg',
      partType: 'action_item',
      partId: 'act',
      revisionId: null,
    });
    expect(source.key).toContain('action_item|act');
  });

  it('captures work with no assignee (assigneeId: null) without error', () => {
    const { app, calls } = makeApp();
    const unassignedSource = makeMeetingActionSource('mtg-u', 'Standup', 'act-u');
    const result = createWorkFromSource(
      app as never,
      unassignedSource,
      {
        title: 'Unassigned capture item',
        projectId: Q4L.id,
        assigneeId: null,
        dueDate: null,
        priority: 'medium',
      },
      { available: true }
    );
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.assigneeId).toBeNull();
  });
});
