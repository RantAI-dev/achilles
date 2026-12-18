import { describe, expect, it } from 'bun:test';
import { canViewProject } from '../../../../lib/permissions';
import { computeProjectHealth } from '../health';
import { getProjectAccess, linkedProductKeys } from '../permissions';
import { computeWorkload } from '../workload';
import { makeDelivery, makeItem, makeProject, makeTeam, makeUser } from './fixtures';

const financeTeam = makeTeam({ id: 'finance', name: 'Finance & Ops', handle: 'finance', leadId: 'financeLead', memberIds: ['financeLead', 'financeMember'] });
const engTeam = makeTeam({ id: 'eng', name: 'Engineering', handle: 'engineering', leadId: 'engLead', memberIds: ['engLead', 'member'] });
const teams = [financeTeam, engTeam];
const users = [
  makeUser({ id: 'lead', name: 'Project Lead', orgRole: 'member' }),
  makeUser({ id: 'member', name: 'Engineer', orgRole: 'member', departmentName: 'Engineering' }),
  makeUser({ id: 'financeLead', name: 'Finance Lead', orgRole: 'member', departmentName: 'Finance' }),
  makeUser({ id: 'financeMember', name: 'Finance Member', orgRole: 'member', departmentName: 'Finance' }),
  makeUser({ id: 'admin', name: 'Admin', orgRole: 'admin' }),
  makeUser({ id: 'guest', name: 'Guest', orgRole: 'guest' }),
];

describe('portfolio and project privacy', () => {
  it('hides private projects from an admin without membership and allows lead/members', () => {
    const privateProject = makeProject({ visibility: 'private', leadId: 'lead', memberIds: ['lead'] });
    expect(canViewProject(users[4], privateProject, teams)).toBe(false);
    expect(canViewProject(users[0], privateProject, teams)).toBe(true);
    expect(canViewProject(users[2], privateProject, teams)).toBe(false);
  });

  it('separates budget read and edit rights across lead, Finance and ordinary members', () => {
    const project = makeProject({ leadId: 'lead' });
    for (const actor of [users[0], users[4]]) {
      expect(getProjectAccess(actor, project, teams)).toMatchObject({
        canManage: true, canReadBudget: false, canManageBudget: false,
      });
    }
    const leadAccess = getProjectAccess(users[0], project, teams, {
      key: 'project:p1', name: project.name, canManage: true, archived: false, budgetAccess: 'manage',
    });
    expect(leadAccess.canManage).toBe(true);
    expect(leadAccess.canReadBudget).toBe(true);
    expect(leadAccess.canManageBudget).toBe(true);

    const memberAccess = getProjectAccess(users[1], project, teams);
    expect(memberAccess.canManage).toBe(false);
    expect(memberAccess.canReadBudget).toBe(false);
    expect(memberAccess.canManageBudget).toBe(false);

    const financeAccess = getProjectAccess(users[3], project, teams, {
      key: 'project:p1', name: project.name, canManage: false, archived: false, budgetAccess: 'read',
    });
    expect(financeAccess.canManage).toBe(false);
    expect(financeAccess.canReadBudget).toBe(true);
    expect(financeAccess.canManageBudget).toBe(false);

    const guestAccess = getProjectAccess(users[5], protectedProject(), teams);
    expect(guestAccess.canManage).toBe(false);
    expect(guestAccess.canReadBudget).toBe(false);
  });

  it('grants management through visible context canManage and blocks guests from editing', () => {
    const project = makeProject({ leadId: 'lead' });
    const context = { key: 'project:p1' as const, name: 'Project', canManage: true, archived: false };
    expect(getProjectAccess(users[1], project, teams, context).canManage).toBe(true);
    const guest = getProjectAccess(users[5], { ...protectedProject(), memberIds: ['guest'] }, teams, context);
    expect(guest.canManage).toBe(false);
    expect(guest.canEditDelivery).toBe(false);
    expect(guest.canEditItem(makeItem({ assigneeId: 'lead' }))).toBe(false);
    expect(guest.canEditItem(makeItem({ assigneeId: 'guest' }))).toBe(true);
  });

  it('rejects team-name grants, unrelated contexts and stale project access', () => {
    const project = makeProject();
    const fake = makeTeam({ id: 'fake', leadId: 'member', name: 'Finance reviews', memberIds: ['member'] });
    expect(getProjectAccess(users[1], project, [fake]).canReadBudget).toBe(false);
    const grant = {
      key: 'project:other' as const, name: 'Other', canManage: true, archived: false, budgetAccess: 'manage' as const,
    };
    expect(getProjectAccess(users[1], project, teams, grant).canManage).toBe(false);
    const hidden = getProjectAccess(users[1], { ...project, visibility: 'private', memberIds: [] },
      teams, { ...grant, key: 'project:p1' });
    expect(hidden.canView).toBe(false);
    expect(hidden.canReadBudget).toBe(false);
    expect(hidden.canEditItem(makeItem())).toBe(false);
  });

  it('filters budget risk causes and never exposes amounts to users without cost access', () => {
    const project = makeProject({ leadId: 'lead' });
    const item = makeItem({ status: 'in_progress', dueDate: '2026-12-12' });
    const delivery = makeDelivery({
      targetDate: '2026-12-20',
      budget: { currency: 'USD', budget: 100, spent: 80, committed: 40 },
    });
    const hidden = computeProjectHealth(project, [item], delivery, { canReadBudget: false });
    expect(hidden.health).toBe('At risk');
    expect(hidden.causes.some((cause) => cause.kind === 'budget')).toBe(true);
    expect(hidden.visibleCauses.some((cause) => cause.kind === 'budget')).toBe(false);
    const serialized = JSON.stringify(hidden.visibleCauses);
    expect(serialized).not.toContain('$');
    expect(serialized).not.toContain('100');
    expect(serialized).not.toContain('40');
    expect(serialized).toContain('restricted');

    const visible = computeProjectHealth(project, [item], delivery, { canReadBudget: true });
    expect(visible.visibleCauses.some((cause) => cause.kind === 'budget')).toBe(true);
  });

  it('deduplicates linked products and excludes archived projects from workload', () => {
    const teamsSurface = {
      contexts: [
        { key: 'product:a' as const, name: 'Achilles', canManage: true, archived: false },
        { key: 'product:a' as const, name: 'Achilles duplicate', canManage: true, archived: false },
        { key: 'product:b' as const, name: 'TokenHub', canManage: true, archived: false },
      ],
      productProjects: (key: `product:${string}`) =>
        key === 'product:a' ? ['p1', 'p1', 'p2'] : ['p2'],
    };
    expect(linkedProductKeys(teamsSurface, 'p1')).toEqual(['product:a']);
    expect(linkedProductKeys(teamsSurface, 'p2')).toEqual(['product:a', 'product:b']);

    const active = makeItem({
      id: 'active',
      projectId: 'p1',
      assigneeId: 'member',
      dueDate: '2026-12-05',
      storyPoints: 8,
      estimateHours: 2,
    });
    const archivedItem = makeItem({ id: 'archived', projectId: 'p9', assigneeId: 'member', dueDate: '2026-12-05' });
    const undated = makeItem({ id: 'undated', projectId: 'p1', assigneeId: 'member', dueDate: '' });
    const summary = computeWorkload(
      [active, archivedItem, undated],
      users,
      new Set(['p9']),
      () => makeDelivery({ targetDate: '2026-12-20' }),
      '2026-12-10'
    );
    const memberRow = summary.groups.find((group) => group.userId === 'member');
    expect(memberRow?.items.map((item) => item.id)).toEqual(['active']);
    expect(memberRow?.overdue.map((item) => item.id)).toEqual(['active']);
    expect(memberRow?.hours).toBe(2);
    expect(memberRow?.unestimatedCount).toBe(0);
    // Story points are not hours.
    expect(memberRow?.hours).not.toBe(8);
    expect(summary.undated.map((item) => item.id)).toEqual(['undated']);
  });
});

function protectedProject() {
  return makeProject({
    visibility: 'team',
    leadId: 'lead',
    memberIds: ['lead'],
    ownerTeamId: 'eng',
  });
}
