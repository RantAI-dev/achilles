import { describe, expect, it } from 'bun:test';
import type { Conversation, Member } from '../../api/clients/chat';
import type { Team, UserProfile, WorkspaceAsset, WorkspaceSpace } from '../../types/achilles';
import {
  buildChannelSharedContent,
  channelAuditReason,
  intersectAssetsForChannelAudience,
  resolveChannelAudience,
} from '../channelAgentAudience';

const ALEX = 'user-alex';
const JORDAN = 'user-jordan';
const TAYLOR = 'user-taylor';
const CHANNEL = 'channel-1';

function user(id: string, patch: Partial<UserProfile> = {}): UserProfile {
  return {
    id,
    name: id,
    initials: 'U',
    role: 'Member',
    orgRole: 'member',
    departmentId: 'dept-1',
    departmentName: 'Product',
    email: `${id}@example.test`,
    timezone: 'Asia/Jakarta',
    workingHours: '9-5',
    status: 'available',
    avatarColor: '#000000',
    ...patch,
  };
}

const alex = user(ALEX, { orgRole: 'owner' });
const jordan = user(JORDAN);
const taylor = user(TAYLOR, { orgRole: 'guest' });
const users = [alex, jordan, taylor];

const companySpace: WorkspaceSpace = {
  id: 'space-company',
  name: 'Company handbook',
  description: '',
  visibility: 'company',
  defaultAccess: 'view',
  managerIds: [],
  icon: 'book',
};
// A private Space whose listed rows prove Jordan's membership.
const privateSpace: WorkspaceSpace = {
  id: 'space-private',
  name: 'Pilot',
  description: '',
  visibility: 'private',
  defaultAccess: 'view',
  managerIds: [ALEX],
  memberIds: [JORDAN],
  icon: 'lock',
};
const spaces = [companySpace, privateSpace];
const teams: Team[] = [];

function asset(patch: Partial<WorkspaceAsset>): WorkspaceAsset {
  return {
    id: 'asset-1',
    title: 'Guide',
    type: 'doc',
    folder: 'Company handbook',
    driveSection: 'shared-drives',
    spaceId: 'space-company',
    ownerId: ALEX,
    updatedAt: '2026-01-01',
    starred: false,
    linkAccess: 'private',
    disableDownload: true,
    guests: [],
    description: 'Shared guide',
    ...patch,
  };
}

const guide = asset({ id: 'asset-guide' });
const pilotFile = asset({
  id: 'asset-pilot',
  title: 'Pilot secrets',
  spaceId: 'space-private',
  folder: 'Pilot',
  description: 'Secret scope',
});
const excludedFile = asset({ id: 'asset-excluded', title: 'Excluded', aiExcluded: true });

function member(userId: string, patch: Partial<Member> = {}): Member {
  return {
    userId,
    displayName: userId,
    isActive: true,
    isExternal: false,
    isGuest: userId === TAYLOR,
    lastReadSeq: 0,
    hiddenThroughSeq: null,
    role: 'member',
    ...patch,
  };
}

function conversation(memberCount: number): Conversation {
  return {
    id: CHANNEL,
    kind: 'channel',
    name: 'Product Team',
    description: '',
    peer: null,
    hasExternalGuests: false,
    isExternal: false,
    createdBy: ALEX,
    memberCount,
    lastSeq: 0,
    lastReadSeq: 0,
    hiddenThroughSeq: null,
    unreadCount: 0,
    lastMessageAt: null,
    lastMessage: null,
    archivedAt: null,
    archivedBy: null,
    historyVisibleToNewMembers: true,
    activeCall: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

type ResolveArgs = Parameters<typeof resolveChannelAudience>[0];

function resolve(patch: Partial<ResolveArgs> = {}) {
  return resolveChannelAudience({
    isDemoMode: true,
    channelId: CHANNEL,
    callerId: ALEX,
    conversations: [conversation(2)],
    members: [member(ALEX), member(JORDAN)],
    users,
    ...patch,
  });
}

describe('resolveChannelAudience', () => {
  it('resolves every active member, guests included', () => {
    const audience = resolve({
      conversations: [conversation(3)],
      members: [member(ALEX), member(JORDAN), member(TAYLOR)],
    });
    expect(audience.kind).toBe('shared');
    if (audience.kind === 'shared') {
      expect(audience.members.map((m) => m.id)).toEqual([ALEX, JORDAN, TAYLOR]);
    }
  });

  it('excludes a confirmed inactive member without letting them restrict', () => {
    const audience = resolve({ members: [member(ALEX), member(JORDAN, { isActive: false })] });
    expect(audience.kind).toBe('shared');
    if (audience.kind === 'shared') expect(audience.members.map((m) => m.id)).toEqual([ALEX]);
  });

  it('never silently drops a member with no profile', () => {
    expect(resolve({ members: [member(ALEX), member('user-ghost')] }).kind).toBe('private');
    expect(
      resolve({ members: [member(ALEX), member('user-ghost', { isActive: false })] }).kind
    ).toBe('private');
  });

  it('falls back privately for an unknown channel, a short roster, or no roster', () => {
    expect(resolve({ conversations: [conversation(2)] }).kind).toBe('shared');
    expect(resolve({ channelId: 'channel-other' }).kind).toBe('private');
    expect(resolve({ conversations: [conversation(3)] }).kind).toBe('private');
    expect(resolve({ members: undefined }).kind).toBe('private');
    expect(resolve({ members: [] }).kind).toBe('private');
    expect(resolve({ conversations: undefined }).kind).toBe('private');
  });

  it('falls back privately when the caller is not an active member', () => {
    expect(resolve({ members: [member(JORDAN), member(TAYLOR)] }).kind).toBe('private');
  });

  it('is always private on the API door', () => {
    expect(resolve({ isDemoMode: false }).kind).toBe('private');
    expect(resolve({ channelId: undefined }).kind).toBe('private');
  });
});

describe('intersectAssetsForChannelAudience', () => {
  it('keeps only files every active member may read', () => {
    const kept = intersectAssetsForChannelAudience(
      [guide, pilotFile],
      [alex, jordan],
      spaces,
      teams,
      []
    );
    expect(kept.map((a) => a.id)).toEqual(['asset-guide', 'asset-pilot']);
  });

  it('drops a private file when any active member is outside its Space', () => {
    const outsider = user('user-outsider');
    const kept = intersectAssetsForChannelAudience(
      [guide, pilotFile],
      [alex, outsider],
      spaces,
      teams,
      []
    );
    expect(kept.map((a) => a.id)).toEqual(['asset-guide']);
  });

  it('lets an active guest restrict the intersection and drops governance-excluded files', () => {
    expect(
      intersectAssetsForChannelAudience([guide, pilotFile], [alex, taylor], spaces, teams, [])
    ).toEqual([]);
    expect(
      intersectAssetsForChannelAudience([excludedFile], [alex], spaces, teams, []).map((a) => a.id)
    ).toEqual([]);
  });
});

describe('channel output and audit formatting', () => {
  it('names only approved files, with no folder or refusal wording', () => {
    const agent = {
      id: 'agent-1',
      name: 'Helper',
      handle: 'helper',
    } as Parameters<typeof buildChannelSharedContent>[0];
    const content = buildChannelSharedContent(agent, [guide]);
    expect(content).toContain('Guide');
    expect(content).not.toContain('Company handbook');
    expect(content.toLowerCase()).not.toContain('suppressed');
    expect(content.toLowerCase()).not.toContain('excluded');
    expect(channelAuditReason(1)).toBe('Retrieved 1 asset(s) for the channel audience.');
  });
});
