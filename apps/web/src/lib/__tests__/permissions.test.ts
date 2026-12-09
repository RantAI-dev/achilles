// CI proof: a protected path changed without the owner-approved label.
import { describe, expect, it } from 'bun:test';
import type {
  AgentDefinition,
  ApprovalRequest,
  CalendarEvent,
  ChatChannel,
  TaskProject,
  Team,
  UserProfile,
  WorkspaceAsset,
  WorkspaceSpace,
} from '../../types/achilles';
import {
  canAccessAdminConsole,
  canDecideApproval,
  canEditAsset,
  canEditInSpace,
  canInviteAgentToChannel,
  canManageAgent,
  canManageProject,
  canShareAsset,
  canViewAgent,
  canViewAsset,
  canViewChannel,
  canViewProject,
  canViewSpace,
  getCalendarEventVisibility,
  getPersonaRoleBadge,
} from '../permissions';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeUser(overrides: Partial<UserProfile> & Pick<UserProfile, 'id' | 'orgRole' | 'email'>): UserProfile {
  return {
    name: overrides.id,
    initials: 'XX',
    role: 'Staff',
    departmentId: 'd-1',
    departmentName: 'Dept',
    timezone: 'WIB (GMT+7)',
    workingHours: '09:00-18:00',
    status: 'available',
    avatarColor: 'blue',
    ...overrides,
  };
}

const owner = makeUser({ id: 'u-owner', orgRole: 'owner', email: 'owner@acme.test' });
const admin = makeUser({ id: 'u-admin', orgRole: 'admin', email: 'admin@acme.test' });
const lead = makeUser({ id: 'u-lead', orgRole: 'member', email: 'lead@acme.test' });
const member = makeUser({ id: 'u-member', orgRole: 'member', email: 'member@acme.test' });
const guest = makeUser({ id: 'u-guest', orgRole: 'guest', email: 'guest@partner.test' });
const outsider = makeUser({ id: 'u-outsider', orgRole: 'member', email: 'outsider@acme.test' });
const users = [owner, admin, lead, member, guest, outsider];

const teamA: Team = {
  id: 't-a',
  name: 'Product',
  handle: 'product',
  description: 'Product team',
  leadId: 'u-lead',
  memberIds: ['u-member'],
};
const teams = [teamA];

const companySpace: WorkspaceSpace = {
  id: 's-company',
  name: 'Company Handbook',
  description: '',
  visibility: 'company',
  defaultAccess: 'view',
  managerIds: [],
  icon: 'book',
};
const teamSpaceView: WorkspaceSpace = {
  id: 's-team-view',
  name: 'Product Space',
  description: '',
  visibility: 'team',
  defaultAccess: 'view',
  teamId: 't-a',
  managerIds: [],
  icon: 'layers',
};
const teamSpaceEdit: WorkspaceSpace = {
  ...teamSpaceView,
  id: 's-team-edit',
  defaultAccess: 'edit',
};
const privateSpace: WorkspaceSpace = {
  id: 's-private',
  name: 'Member Private',
  description: '',
  visibility: 'private',
  defaultAccess: 'view',
  managerIds: ['u-member'],
  memberIds: ['u-member'],
  icon: 'lock',
};
const spaces = [companySpace, teamSpaceView, teamSpaceEdit, privateSpace];

function makeAsset(overrides: Partial<WorkspaceAsset> & Pick<WorkspaceAsset, 'id' | 'ownerId'>): WorkspaceAsset {
  return {
    title: overrides.id,
    type: 'doc',
    folder: 'Root',
    driveSection: 'my-drive',
    updatedAt: '2026-12-01T00:00:00Z',
    starred: false,
    linkAccess: 'private',
    disableDownload: false,
    guests: [],
    description: '',
    ...overrides,
  };
}

const myDriveAsset = makeAsset({ id: 'a-my-drive', ownerId: 'u-member' });
const companySpaceAsset = makeAsset({
  id: 'a-company',
  ownerId: 'u-owner',
  spaceId: 's-company',
  driveSection: 'shared-drives',
});
const teamViewAsset = makeAsset({
  id: 'a-team-view',
  ownerId: 'u-owner',
  spaceId: 's-team-view',
  driveSection: 'shared-drives',
});
const teamEditAsset = makeAsset({
  id: 'a-team-edit',
  ownerId: 'u-owner',
  spaceId: 's-team-edit',
  driveSection: 'shared-drives',
});
const privateSpaceAsset = makeAsset({
  id: 'a-private',
  ownerId: 'u-owner',
  spaceId: 's-private',
});
const sharedWithMeOrgLink = makeAsset({
  id: 'a-shared-org',
  ownerId: 'u-owner',
  driveSection: 'shared-with-me',
  linkAccess: 'org',
});
const sharedWithMePrivate = makeAsset({
  id: 'a-shared-private',
  ownerId: 'u-owner',
  driveSection: 'shared-with-me',
  linkAccess: 'private',
});
const sharedDrivesUnspaced = makeAsset({
  id: 'a-drive-unspaced',
  ownerId: 'u-owner',
  driveSection: 'shared-drives',
});
const guestEditorAsset = makeAsset({
  id: 'a-guest-editor',
  ownerId: 'u-member',
  driveSection: 'shared-with-me',
  guests: [{ email: 'guest@partner.test', name: 'Guest', role: 'Editor', external: true }],
});
const guestViewerAsset = makeAsset({
  id: 'a-guest-viewer',
  ownerId: 'u-member',
  driveSection: 'shared-with-me',
  guests: [{ email: 'guest@partner.test', name: 'Guest', role: 'Viewer', external: true }],
});

const projectCompany: TaskProject = {
  id: 'p-company',
  key: 'CMP',
  name: 'Company Launch',
  color: 'blue',
  description: '',
  leadId: 'u-lead',
  memberIds: ['u-member'],
  visibility: 'company',
};
const projectTeam: TaskProject = {
  id: 'p-team',
  key: 'TMA',
  name: 'Product Roadmap',
  color: 'emerald',
  description: '',
  leadId: 'u-lead',
  memberIds: ['u-member'],
  ownerTeamId: 't-a',
  visibility: 'team',
};
const projectTeamOutside: TaskProject = {
  id: 'p-outside',
  key: 'OUT',
  name: 'Other Team Project',
  color: 'amber',
  description: '',
  leadId: 'u-other',
  memberIds: [],
  ownerTeamId: 't-missing',
  visibility: 'team',
};
const projectPrivate: TaskProject = {
  id: 'p-private',
  key: 'PRV',
  name: 'Private Project',
  color: 'sky',
  description: '',
  leadId: 'u-lead',
  memberIds: ['u-member'],
  visibility: 'private',
};
const projectPrivateWithGuest: TaskProject = {
  id: 'p-guest',
  key: 'GST',
  name: 'Guest Project',
  color: 'rose',
  description: '',
  leadId: 'u-lead',
  memberIds: ['u-member', 'u-guest'],
  visibility: 'private',
};
const projects = [projectCompany, projectTeam, projectTeamOutside, projectPrivate, projectPrivateWithGuest];

const teamChannel: ChatChannel = {
  id: 'ch-team',
  name: 'product-general',
  kind: 'channel',
  unreadByUser: {},
  description: '',
  memberIds: ['u-lead', 'u-member'],
};
const dmChannel: ChatChannel = {
  id: 'ch-dm',
  name: 'DM',
  kind: 'dm',
  unreadByUser: {},
  description: '',
  memberIds: ['u-member', 'u-lead'],
};
const guestChannel: ChatChannel = {
  id: 'ch-guest',
  name: 'vendor-sync',
  kind: 'channel',
  unreadByUser: {},
  description: '',
  memberIds: ['u-lead', 'u-guest'],
};

function makeApproval(overrides: Partial<ApprovalRequest>): ApprovalRequest {
  return {
    id: 'ap-1',
    code: 'APR-1',
    title: 'Laptop purchase',
    category: 'Equipment',
    requesterId: 'u-member',
    summary: '',
    submittedAt: '2026-12-01T00:00:00Z',
    status: 'pending',
    chain: [
      { approverId: 'u-lead', roleLabel: 'Team Lead', state: 'current' },
      { approverId: 'u-admin', roleLabel: 'Admin', state: 'waiting' },
    ],
    chatChannelId: 'ch-team',
    ...overrides,
  };
}

function makeAgent(overrides: Partial<AgentDefinition> & Pick<AgentDefinition, 'id' | 'visibility' | 'ownerId'>): AgentDefinition {
  return {
    name: overrides.id,
    handle: overrides.id,
    tagline: '',
    description: '',
    icon: 'bot',
    accentTone: 'blue',
    status: 'published',
    instructions: '',
    starterPrompts: [],
    knowledgeSpaceIds: [],
    knowledgeProjectIds: [],
    knowledgeAssetIds: [],
    allowedTools: [],
    autonomyMode: 'read-only',
    allowExternalGuests: false,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    usageCount: 0,
    ...overrides,
  };
}

const personalAgent = makeAgent({ id: 'ag-personal', visibility: 'personal', ownerId: 'u-member' });
const teamAgent = makeAgent({
  id: 'ag-team',
  visibility: 'team',
  ownerId: 'u-lead',
  ownerTeamId: 't-a',
});
const orgAgent = makeAgent({ id: 'ag-org', visibility: 'organization', ownerId: 'u-member' });
const draftOrgAgent = makeAgent({
  id: 'ag-draft',
  visibility: 'organization',
  ownerId: 'u-member',
  status: 'draft',
});
const projectAgent = makeAgent({
  id: 'ag-project',
  visibility: 'project',
  ownerId: 'u-lead',
  projectId: 'p-guest',
  allowExternalGuests: true,
});
const projectAgentInternal = makeAgent({
  id: 'ag-project-internal',
  visibility: 'project',
  ownerId: 'u-lead',
  projectId: 'p-guest',
  allowExternalGuests: false,
});

function makeEvent(overrides: Partial<CalendarEvent> & Pick<CalendarEvent, 'id' | 'layer' | 'attendeeIds'>): CalendarEvent {
  return {
    title: overrides.id,
    date: '2026-12-02',
    dayIndex: 2,
    startHour: 10,
    durationHours: 1,
    color: 'blue',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('canAccessAdminConsole', () => {
  it('allows only owner and admin org roles', () => {
    expect(canAccessAdminConsole(owner)).toBe(true);
    expect(canAccessAdminConsole(admin)).toBe(true);
    expect(canAccessAdminConsole(lead)).toBe(false);
    expect(canAccessAdminConsole(member)).toBe(false);
    expect(canAccessAdminConsole(guest)).toBe(false);
  });
});

describe('canViewSpace', () => {
  it('shows company spaces to everyone except guests', () => {
    expect(canViewSpace(owner, companySpace, teams)).toBe(true);
    expect(canViewSpace(lead, companySpace, teams)).toBe(true);
    expect(canViewSpace(member, companySpace, teams)).toBe(true);
    expect(canViewSpace(guest, companySpace, teams)).toBe(false);
  });

  it('shows team spaces to org admins, the team lead, team members and managers only', () => {
    expect(canViewSpace(owner, teamSpaceView, teams)).toBe(true);
    expect(canViewSpace(admin, teamSpaceView, teams)).toBe(true);
    expect(canViewSpace(lead, teamSpaceView, teams)).toBe(true);
    expect(canViewSpace(member, teamSpaceView, teams)).toBe(true);
    expect(canViewSpace(outsider, teamSpaceView, teams)).toBe(false);
    expect(canViewSpace(guest, teamSpaceView, teams)).toBe(false);
  });

  it('shows private spaces only to listed managers and members, not to org admins', () => {
    expect(canViewSpace(member, privateSpace, teams)).toBe(true);
    expect(canViewSpace(owner, privateSpace, teams)).toBe(false);
    expect(canViewSpace(admin, privateSpace, teams)).toBe(false);
    expect(canViewSpace(lead, privateSpace, teams)).toBe(false);
  });
});

describe('canEditInSpace', () => {
  it('lets managers and org admins edit company spaces regardless of default access', () => {
    expect(canEditInSpace(owner, companySpace, teams)).toBe(true);
    expect(canEditInSpace(admin, companySpace, teams)).toBe(true);
  });

  it('denies plain members on view-only spaces and allows them on edit-default spaces', () => {
    expect(canEditInSpace(member, teamSpaceView, teams)).toBe(false);
    expect(canEditInSpace(member, teamSpaceEdit, teams)).toBe(true);
    expect(canEditInSpace(member, companySpace, teams)).toBe(false);
  });

  it('never grants edit to guests, even on edit-default spaces', () => {
    expect(canEditInSpace(guest, teamSpaceEdit, teams)).toBe(false);
  });

  it('lets the team lead edit their team space', () => {
    expect(canEditInSpace(lead, teamSpaceView, teams)).toBe(true);
  });
});

describe('canViewAsset', () => {
  it('keeps My Drive files private to the owner, even from org admins', () => {
    expect(canViewAsset(member, myDriveAsset, spaces, teams)).toBe(true);
    expect(canViewAsset(owner, myDriveAsset, spaces, teams)).toBe(false);
    expect(canViewAsset(admin, myDriveAsset, spaces, teams)).toBe(false);
  });

  it('grants explicitly listed external guests access to files shared with them, but not to unshared My Drive files', () => {
    expect(canViewAsset(guest, guestViewerAsset, spaces, teams)).toBe(true);
    expect(canViewAsset(guest, myDriveAsset, spaces, teams)).toBe(false);
  });

  it('follows space visibility for files placed in a space', () => {
    expect(canViewAsset(member, companySpaceAsset, spaces, teams)).toBe(true);
    expect(canViewAsset(guest, companySpaceAsset, spaces, teams)).toBe(false);
    expect(canViewAsset(outsider, teamViewAsset, spaces, teams)).toBe(false);
    expect(canViewAsset(member, privateSpaceAsset, spaces, teams)).toBe(true);
    expect(canViewAsset(outsider, privateSpaceAsset, spaces, teams)).toBe(false);
  });

  it('falls back to owner-only access when the referenced space does not exist', () => {
    const orphan = makeAsset({ id: 'a-orphan', ownerId: 'u-member', spaceId: 's-missing' });
    expect(canViewAsset(member, orphan, spaces, teams)).toBe(true);
    expect(canViewAsset(owner, orphan, spaces, teams)).toBe(false);
  });

  it('shows shared-with-me files to everyone internal only when link access is org-wide', () => {
    expect(canViewAsset(member, sharedWithMeOrgLink, spaces, teams)).toBe(true);
    expect(canViewAsset(member, sharedWithMePrivate, spaces, teams)).toBe(false);
  });

  it('hides unspaced files from external guests unless explicitly shared', () => {
    expect(canViewAsset(guest, sharedWithMeOrgLink, spaces, teams)).toBe(false);
    expect(canViewAsset(guest, sharedDrivesUnspaced, spaces, teams)).toBe(false);
  });

  it('shows unspaced shared-drive files to internal users', () => {
    expect(canViewAsset(member, sharedDrivesUnspaced, spaces, teams)).toBe(true);
    expect(canViewAsset(admin, sharedDrivesUnspaced, spaces, teams)).toBe(true);
  });
});

describe('canEditAsset', () => {
  it('follows the space edit rules for space files', () => {
    expect(canEditAsset(member, teamEditAsset, spaces, teams)).toBe(true);
    expect(canEditAsset(member, teamViewAsset, spaces, teams)).toBe(false);
    expect(canEditAsset(lead, teamViewAsset, spaces, teams)).toBe(true);
  });

  it('lets owners edit their My Drive files and nobody else', () => {
    expect(canEditAsset(member, myDriveAsset, spaces, teams)).toBe(true);
    expect(canEditAsset(owner, myDriveAsset, spaces, teams)).toBe(false);
  });

  it('allows explicit guest editors but not guest viewers', () => {
    expect(canEditAsset(guest, guestEditorAsset, spaces, teams)).toBe(true);
    expect(canEditAsset(guest, guestViewerAsset, spaces, teams)).toBe(false);
  });

  it('lets org admins edit unspaced shared-drive files and denies plain members', () => {
    expect(canEditAsset(admin, sharedDrivesUnspaced, spaces, teams)).toBe(true);
    expect(canEditAsset(member, sharedDrivesUnspaced, spaces, teams)).toBe(false);
  });
});

describe('canShareAsset', () => {
  it('lets the owner share their own file', () => {
    expect(canShareAsset(member, myDriveAsset, spaces, teams)).toBe(true);
  });

  it('blocks guests from re-sharing files they do not own', () => {
    expect(canShareAsset(guest, guestEditorAsset, spaces, teams)).toBe(false);
  });

  it('lets space managers share, and edit-default members share, but not view-only members', () => {
    expect(canShareAsset(member, privateSpaceAsset, spaces, teams)).toBe(true);
    expect(canShareAsset(member, teamEditAsset, spaces, teams)).toBe(true);
    expect(canShareAsset(member, teamViewAsset, spaces, teams)).toBe(false);
  });

  it('restricts unspaced shared-drive sharing to org admins', () => {
    expect(canShareAsset(admin, sharedDrivesUnspaced, spaces, teams)).toBe(true);
    expect(canShareAsset(member, sharedDrivesUnspaced, spaces, teams)).toBe(false);
  });
});

describe('canViewChannel', () => {
  it('shows a channel only to its members', () => {
    expect(canViewChannel(member, teamChannel)).toBe(true);
    expect(canViewChannel(outsider, teamChannel)).toBe(false);
    expect(canViewChannel(guest, teamChannel)).toBe(false);
    expect(canViewChannel(guest, guestChannel)).toBe(true);
  });
});

describe('canViewProject', () => {
  it('shows company projects to everyone except guests', () => {
    expect(canViewProject(member, projectCompany, teams)).toBe(true);
    expect(canViewProject(outsider, projectCompany, teams)).toBe(true);
    expect(canViewProject(guest, projectCompany, teams)).toBe(false);
  });

  it('shows team projects to admins, leads, members and owning-team members', () => {
    expect(canViewProject(admin, projectTeam, teams)).toBe(true);
    expect(canViewProject(lead, projectTeam, teams)).toBe(true);
    expect(canViewProject(member, projectTeam, teams)).toBe(true);
    expect(canViewProject(outsider, projectTeam, teams)).toBe(false);
    expect(canViewProject(guest, projectTeam, teams)).toBe(false);
  });

  it('shows team projects with a missing owning team only to admins and listed people', () => {
    expect(canViewProject(owner, projectTeamOutside, teams)).toBe(true);
    expect(canViewProject(lead, projectTeamOutside, teams)).toBe(false);
    expect(canViewProject(member, projectTeamOutside, teams)).toBe(false);
  });

  it('shows private projects only to lead and members, not to org admins', () => {
    expect(canViewProject(lead, projectPrivate, teams)).toBe(true);
    expect(canViewProject(member, projectPrivate, teams)).toBe(true);
    expect(canViewProject(owner, projectPrivate, teams)).toBe(false);
    expect(canViewProject(admin, projectPrivate, teams)).toBe(false);
    expect(canViewProject(guest, projectPrivate, teams)).toBe(false);
  });
});

describe('canManageProject', () => {
  it('lets the project lead manage the project in every visibility', () => {
    expect(canManageProject(lead, projectCompany, teams)).toBe(true);
    expect(canManageProject(lead, projectPrivate, teams)).toBe(true);
  });

  it('lets org admins manage company and team projects', () => {
    expect(canManageProject(owner, projectCompany, teams)).toBe(true);
    expect(canManageProject(admin, projectTeam, teams)).toBe(true);
  });

  it('does not let org admins manage private projects unless they are members', () => {
    expect(canManageProject(owner, projectPrivate, teams)).toBe(false);
    expect(canManageProject(admin, projectPrivate, teams)).toBe(false);
  });

  it('lets the owning team lead manage a team project', () => {
    const teamLeadProject: TaskProject = { ...projectTeam, leadId: 'u-other' };
    expect(canManageProject(lead, teamLeadProject, teams)).toBe(true);
    expect(canManageProject(member, teamLeadProject, teams)).toBe(false);
  });

  it('denies plain members and guests', () => {
    expect(canManageProject(member, projectCompany, teams)).toBe(false);
    expect(canManageProject(guest, projectCompany, teams)).toBe(false);
  });
});

describe('canDecideApproval', () => {
  it('lets only the current approver decide a pending approval', () => {
    const approval = makeApproval({});
    expect(canDecideApproval(lead, approval)).toBe(true);
    expect(canDecideApproval(admin, approval)).toBe(false);
    expect(canDecideApproval(owner, approval)).toBe(false);
    expect(canDecideApproval(member, approval)).toBe(false);
  });

  it('does not let the approver of a waiting step decide yet', () => {
    const approval = makeApproval({});
    expect(canDecideApproval(admin, approval)).toBe(false);
  });

  it('blocks decisions on approvals that are no longer pending', () => {
    expect(canDecideApproval(lead, makeApproval({ status: 'approved' }))).toBe(false);
    expect(canDecideApproval(lead, makeApproval({ status: 'rejected' }))).toBe(false);
  });
});

describe('canViewAgent', () => {
  it('keeps personal agents private to their owner with no admin bypass', () => {
    expect(canViewAgent(member, personalAgent, teams, projects)).toBe(true);
    expect(canViewAgent(owner, personalAgent, teams, projects)).toBe(false);
    expect(canViewAgent(lead, personalAgent, teams, projects)).toBe(false);
  });

  it('shows team agents to the team, admins and the owner, and hides them from guests', () => {
    expect(canViewAgent(member, teamAgent, teams, projects)).toBe(true);
    expect(canViewAgent(lead, teamAgent, teams, projects)).toBe(true);
    expect(canViewAgent(admin, teamAgent, teams, projects)).toBe(true);
    expect(canViewAgent(outsider, teamAgent, teams, projects)).toBe(false);
    expect(canViewAgent(guest, teamAgent, teams, projects)).toBe(false);
  });

  it('shows published organization agents to all internal users', () => {
    expect(canViewAgent(outsider, orgAgent, teams, projects)).toBe(true);
    expect(canViewAgent(guest, orgAgent, teams, projects)).toBe(false);
  });

  it('shows draft agents only to their owner and org admins', () => {
    expect(canViewAgent(member, draftOrgAgent, teams, projects)).toBe(true);
    expect(canViewAgent(lead, draftOrgAgent, teams, projects)).toBe(false);
    expect(canViewAgent(admin, draftOrgAgent, teams, projects)).toBe(true);
  });

  it('lets guests see a project agent only when it allows external guests and the project includes them', () => {
    expect(canViewAgent(guest, projectAgent, teams, projects)).toBe(true);
    expect(canViewAgent(guest, projectAgentInternal, teams, projects)).toBe(false);
  });

  it('hides project agents whose project is archived or missing', () => {
    const archived: TaskProject = { ...projectPrivateWithGuest, status: 'archived' };
    expect(canViewAgent(member, projectAgent, teams, [archived])).toBe(false);
    const orphan = makeAgent({ id: 'ag-orphan', visibility: 'project', ownerId: 'u-lead', projectId: 'p-none' });
    expect(canViewAgent(member, orphan, teams, projects)).toBe(false);
  });
});

describe('canManageAgent', () => {
  it('keeps personal agents owner-only with no admin bypass', () => {
    expect(canManageAgent(member, personalAgent, teams)).toBe(true);
    expect(canManageAgent(owner, personalAgent, teams)).toBe(false);
    expect(canManageAgent(lead, personalAgent, teams)).toBe(false);
  });

  it('lets the owning team lead and org admins manage a team agent owned by a member', () => {
    const memberTeamAgent = makeAgent({
      id: 'ag-team-by-member',
      visibility: 'team',
      ownerId: 'u-member',
      ownerTeamId: 't-a',
    });
    expect(canManageAgent(lead, memberTeamAgent, teams)).toBe(true);
    expect(canManageAgent(admin, memberTeamAgent, teams)).toBe(true);
    expect(canManageAgent(member, memberTeamAgent, teams)).toBe(true);
    expect(canManageAgent(outsider, memberTeamAgent, teams)).toBe(false);
  });

  it('denies a plain member who does not own a team agent', () => {
    expect(canManageAgent(member, teamAgent, teams)).toBe(false);
  });

  it('lets org admins manage organization agents but not team leads', () => {
    expect(canManageAgent(admin, orgAgent, teams)).toBe(true);
    expect(canManageAgent(lead, orgAgent, teams)).toBe(false);
  });

  it('denies guests everywhere', () => {
    expect(canManageAgent(guest, projectAgent, teams)).toBe(false);
  });
});

describe('canInviteAgentToChannel', () => {
  it('allows a member to invite a published organization agent into a group channel', () => {
    expect(canInviteAgentToChannel(lead, orgAgent, teamChannel, users, teams, spaces, projects)).toEqual({
      allowed: true,
    });
  });

  it('rejects inviting into direct messages', () => {
    const result = canInviteAgentToChannel(lead, orgAgent, dmChannel, users, teams, spaces, projects);
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('Only group channels support inviting additional agents.');
  });

  it('blocks external guests from inviting agents', () => {
    const result = canInviteAgentToChannel(guest, orgAgent, guestChannel, users, teams, spaces, projects);
    expect(result).toEqual({
      allowed: false,
      reason: 'External guests cannot invite agents to channels.',
    });
  });

  it('rejects personal agents and drafts', () => {
    const personal = canInviteAgentToChannel(member, personalAgent, teamChannel, users, teams, spaces, projects);
    expect(personal.allowed).toBe(false);
    expect(personal.reason).toBe('Personal agents are private and cannot be added to shared groups.');

    const draft = canInviteAgentToChannel(member, draftOrgAgent, teamChannel, users, teams, spaces, projects);
    expect(draft.allowed).toBe(false);
    expect(draft.reason).toBe('Draft agents must be published before joining channels.');
  });

  it('rejects an internal agent in a group with an external guest', () => {
    const result = canInviteAgentToChannel(lead, orgAgent, guestChannel, users, teams, spaces, projects);
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('Internal agents cannot join groups with External Guests.');
  });

  it('rejects an agent the invoker cannot view', () => {
    const result = canInviteAgentToChannel(outsider, teamAgent, teamChannel, users, teams, spaces, projects);
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('You do not have access to both this channel and agent.');
  });
});

describe('getCalendarEventVisibility', () => {
  const personalEvent = makeEvent({ id: 'ev-personal', layer: 'personal', attendeeIds: ['u-member'] });
  const teamLeadEvent = makeEvent({ id: 'ev-lead', layer: 'team', attendeeIds: ['u-lead'] });
  const roomEvent = makeEvent({ id: 'ev-room', layer: 'rooms', attendeeIds: [] });

  it('shows full details to attendees', () => {
    expect(getCalendarEventVisibility(member, personalEvent, teams)).toBe('full');
  });

  it('shows teammates sharing a team as busy, without details', () => {
    expect(getCalendarEventVisibility(member, teamLeadEvent, teams)).toBe('busy');
  });

  it('hides events from people who share no team with any attendee, including org admins', () => {
    expect(getCalendarEventVisibility(outsider, teamLeadEvent, teams)).toBe('hidden');
    expect(getCalendarEventVisibility(admin, personalEvent, teams)).toBe('hidden');
  });

  it('hides every internal event from external guests', () => {
    expect(getCalendarEventVisibility(guest, teamLeadEvent, teams)).toBe('hidden');
    expect(getCalendarEventVisibility(guest, personalEvent, teams)).toBe('hidden');
  });

  it('shows room bookings to internal users and hides them from guests', () => {
    expect(getCalendarEventVisibility(outsider, roomEvent, teams)).toBe('full');
    expect(getCalendarEventVisibility(guest, roomEvent, teams)).toBe('hidden');
  });

  it('gives full details to a guest who is an attendee', () => {
    const guestEvent = makeEvent({ id: 'ev-guest', layer: 'personal', attendeeIds: ['u-guest'] });
    expect(getCalendarEventVisibility(guest, guestEvent, teams)).toBe('full');
  });
});

describe('getPersonaRoleBadge', () => {
  it('labels the owner and admin with the same role name the Users table shows', () => {
    expect(getPersonaRoleBadge(owner, teams)).toEqual({ label: 'Owner', kind: 'admin' });
    expect(getPersonaRoleBadge(admin, teams)).toEqual({ label: 'Admin', kind: 'admin' });
  });

  it('labels a team leader as Team Lead', () => {
    expect(getPersonaRoleBadge(lead, teams)).toEqual({ label: 'Team Lead', kind: 'lead' });
  });

  it('labels a regular member as Member', () => {
    expect(getPersonaRoleBadge(member, teams)).toEqual({ label: 'Member', kind: 'member' });
    expect(getPersonaRoleBadge(outsider, teams)).toEqual({ label: 'Member', kind: 'member' });
  });

  it('labels an external guest as Guest', () => {
    expect(getPersonaRoleBadge(guest, teams)).toEqual({ label: 'Guest', kind: 'guest' });
  });

  it('prefers the Admin label over Team Lead for an admin who also leads a team', () => {
    const adminLead = makeUser({ id: 'u-lead', orgRole: 'admin', email: 'lead@acme.test' });
    expect(getPersonaRoleBadge(adminLead, teams)).toEqual({ label: 'Admin', kind: 'admin' });
  });
});
