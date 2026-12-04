import { describe, expect, it } from 'bun:test';
import type { Member } from '../../../api/clients/chat';
import {
  canArchiveGroup,
  canDissolveGroup,
  eligibleSuccessors,
  groupOperatorFor,
  guestOrgActionsFor,
  isEligibleGroupMember,
  memberActionsFor,
  sortGroupMembers,
} from '../groupPermissions';

function person(userId: string, over: Partial<Member> = {}): Member {
  return {
    userId,
    displayName: userId,
    isGuest: false,
    isExternal: false,
    isActive: true,
    lastReadSeq: 0,
    role: 'member',
    ...over,
  };
}

const OWNER = person('owner', { role: 'owner' });
const ADMIN = person('admin', { role: 'admin' });
const MEMBER = person('member');
const GUEST = person('guest', { isGuest: true });
const EXTERNAL = person('external', { isExternal: true });
const DEACTIVATED = person('gone', { isActive: false });

describe('memberActionsFor', () => {
  it('gives the owner make admin, transfer and remove on an eligible member', () => {
    expect(memberActionsFor(OWNER, MEMBER)).toEqual(['make_admin', 'transfer_ownership', 'remove_from_group']);
  });

  it('gives the owner remove admin, transfer and remove on an admin', () => {
    expect(memberActionsFor(OWNER, ADMIN)).toEqual(['remove_admin', 'transfer_ownership', 'remove_from_group']);
  });

  it('never offers make admin or transfer to guests, external or deactivated members', () => {
    for (const target of [GUEST, EXTERNAL, DEACTIVATED]) {
      expect(memberActionsFor(OWNER, target)).toEqual(['remove_from_group']);
    }
  });

  it('lets an admin remove plain members and guests, and nothing else', () => {
    expect(memberActionsFor(ADMIN, MEMBER)).toEqual(['remove_from_group']);
    expect(memberActionsFor(ADMIN, GUEST)).toEqual(['remove_from_group']);
    expect(memberActionsFor(ADMIN, OWNER)).toEqual([]);
    expect(memberActionsFor(ADMIN, person('other-admin', { role: 'admin' }))).toEqual([]);
  });

  it('gives members and guests no actions at all', () => {
    expect(memberActionsFor(MEMBER, GUEST)).toEqual([]);
    expect(memberActionsFor(MEMBER, OWNER)).toEqual([]);
    expect(memberActionsFor(GUEST, MEMBER)).toEqual([]);
    expect(memberActionsFor(undefined, MEMBER)).toEqual([]);
  });

  it('never acts on the caller\'s own row', () => {
    expect(memberActionsFor(OWNER, OWNER)).toEqual([]);
    expect(memberActionsFor(ADMIN, ADMIN)).toEqual([]);
  });
});

describe('eligibility and successors', () => {
  it('counts an active internal non-guest member as eligible', () => {
    expect(isEligibleGroupMember(MEMBER)).toBe(true);
    expect(isEligibleGroupMember(ADMIN)).toBe(true);
    expect(isEligibleGroupMember(GUEST)).toBe(false);
    expect(isEligibleGroupMember(EXTERNAL)).toBe(false);
    expect(isEligibleGroupMember(DEACTIVATED)).toBe(false);
  });

  it('lists eligible successors other than the caller', () => {
    const roster = [OWNER, ADMIN, MEMBER, GUEST, EXTERNAL, DEACTIVATED];
    expect(eligibleSuccessors(roster, OWNER.userId).map((m) => m.userId)).toEqual(['admin', 'member']);
    expect(eligibleSuccessors([OWNER, GUEST], OWNER.userId)).toEqual([]);
  });
});

describe('sortGroupMembers', () => {
  it('orders owner, then admins, then the rest, each group by name', () => {
    const roster = [
      person('zed', { displayName: 'Zed' }),
      person('amy-admin', { displayName: 'Amy', role: 'admin' }),
      person('bob', { displayName: 'bob' }),
      person('own', { displayName: 'Own', role: 'owner' }),
      person('ann', { displayName: 'Ann' }),
    ];
    expect(sortGroupMembers(roster).map((m) => m.displayName)).toEqual(['Own', 'Amy', 'Ann', 'bob', 'Zed']);
  });
});

describe('guestOrgActionsFor', () => {
  // Seen from a guest org: the host's owner is external, the viewer's colleague is not.
  const HOST_OWNER = person('host-owner', { role: 'owner', isExternal: true });
  const VIEWER = person('viewer');
  const COLLEAGUE = person('colleague');
  const roster = [HOST_OWNER, VIEWER, COLLEAGUE];

  it('lets a guest org admin remove a member of their own org', () => {
    expect(guestOrgActionsFor(true, 'nobody', 'admin', roster, VIEWER, COLLEAGUE)).toEqual(['remove_from_group']);
  });

  it('offers nothing on host members, on yourself, to a plain org member, or in an internal group', () => {
    expect(guestOrgActionsFor(true, 'nobody', 'admin', roster, VIEWER, HOST_OWNER)).toEqual([]);
    expect(guestOrgActionsFor(true, 'nobody', 'admin', roster, VIEWER, VIEWER)).toEqual([]);
    expect(guestOrgActionsFor(true, 'nobody', 'member', roster, VIEWER, COLLEAGUE)).toEqual([]);
    expect(guestOrgActionsFor(false, 'nobody', 'admin', roster, VIEWER, COLLEAGUE)).toEqual([]);
  });

  it('offers nothing to a host org admin, whose group owner is not external', () => {
    const hostRoster = [person('owner', { role: 'owner' }), VIEWER, COLLEAGUE];
    expect(guestOrgActionsFor(true, 'nobody', 'admin', hostRoster, VIEWER, COLLEAGUE)).toEqual([]);
  });

  it('still finds the host side through the creator when no owner or admin is left', () => {
    const creator = person('creator', { isExternal: true });
    const noRoles = [creator, VIEWER, COLLEAGUE];
    expect(guestOrgActionsFor(true, 'creator', 'admin', noRoles, VIEWER, COLLEAGUE)).toEqual(['remove_from_group']);
  });
});

describe('canArchiveGroup and canDissolveGroup: the org role counts only for a conversation of the caller\'s org', () => {
  it('an org admin of another org may neither archive nor dissolve a channel', () => {
    const input = { kind: 'channel' as const, callerRole: undefined, orgRole: 'admin' as const, sameOrg: false };
    expect(canArchiveGroup(input)).toBe(false);
    expect(canDissolveGroup(input)).toBe(false);
  });

  it('an org owner of the same org may dissolve a channel they do not belong to', () => {
    expect(canDissolveGroup({ kind: 'channel', callerRole: undefined, orgRole: 'owner', sameOrg: true })).toBe(true);
  });
});

describe('canDissolveGroup', () => {
  const base = { kind: 'channel' as const, sameOrg: true };

  it('is true for the channel owner and for an org owner or admin of the channel\'s org', () => {
    expect(canDissolveGroup({ ...base, callerRole: 'owner', orgRole: 'member' })).toBe(true);
    expect(canDissolveGroup({ ...base, callerRole: undefined, orgRole: 'admin' })).toBe(true);
    expect(canDissolveGroup({ ...base, callerRole: 'member', orgRole: 'owner' })).toBe(true);
  });

  it('is false for a channel admin, a member and a guest, unless the org role says otherwise', () => {
    expect(canDissolveGroup({ ...base, callerRole: 'admin', orgRole: 'member' })).toBe(false);
    expect(canDissolveGroup({ ...base, callerRole: 'member', orgRole: 'member' })).toBe(false);
    expect(canDissolveGroup({ ...base, callerRole: 'member', orgRole: 'guest' })).toBe(false);
  });

  it('is false for every DM kind, whatever the roles', () => {
    expect(canDissolveGroup({ kind: 'dm', callerRole: 'owner', orgRole: 'owner', sameOrg: true })).toBe(false);
    expect(canDissolveGroup({ kind: 'ext_dm', callerRole: 'owner', orgRole: 'admin', sameOrg: true })).toBe(false);
  });
});

describe('groupOperatorFor: an org role counts only in the group\'s own org', () => {
  const VIEWER = person('viewer');
  const internal = { kind: 'channel' as const, isExternal: false, createdBy: 'viewer' };
  const external = { kind: 'channel' as const, isExternal: true, createdBy: 'host-owner' };

  it('lets an org admin of the host org archive and dissolve an external group', () => {
    const hostSide = [person('host-owner', { role: 'owner' }), VIEWER, person('guest-side', { isExternal: true })];
    const input = groupOperatorFor(external, hostSide, false, 'viewer', 'admin');
    expect(canArchiveGroup(input)).toBe(true);
    expect(canDissolveGroup(input)).toBe(true);
  });

  it('offers neither to a guest org admin who joined an external group', () => {
    const guestSide = [person('host-owner', { role: 'owner', isExternal: true }), VIEWER];
    const input = groupOperatorFor(external, guestSide, false, 'viewer', 'admin');
    expect(input.sameOrg).toBe(false);
    expect(canArchiveGroup(input)).toBe(false);
    expect(canDissolveGroup(input)).toBe(false);
  });

  it('offers neither on an external group until its roster loads, and keeps an internal group as it is', () => {
    expect(canDissolveGroup(groupOperatorFor(external, [], true, 'viewer', 'owner'))).toBe(false);
    expect(canDissolveGroup(groupOperatorFor(internal, [], true, 'viewer', 'owner'))).toBe(true);
  });
});
