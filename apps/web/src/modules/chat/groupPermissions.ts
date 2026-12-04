import type { Conversation, Member } from '../../api/clients/chat';
import type { OrgRole } from '../../types/achilles';

/** The member actions the group info panel offers. The server enforces the same rules (docs/chat.md). */
export type GroupMemberAction = 'make_admin' | 'remove_admin' | 'transfer_ownership' | 'remove_from_group';

/** The fields the rules read. `Member` satisfies it; so does any row with the same shape. */
export type GroupPerson = Pick<Member, 'userId' | 'role' | 'isGuest' | 'isExternal' | 'isActive'>;

/**
 * May hold owner or admin: internal to the channel, not a guest, and active. Guests, external members
 * and deactivated members are never eligible.
 */
export function isEligibleGroupMember(person: Pick<Member, 'isGuest' | 'isExternal' | 'isActive'>): boolean {
  return !person.isGuest && !person.isExternal && person.isActive;
}

/**
 * The actions `caller` may take on `target`, in menu order. Members and guests get none, nobody
 * acts on their own row, and nothing targets the owner.
 */
export function memberActionsFor(caller: GroupPerson | undefined, target: GroupPerson): GroupMemberAction[] {
  if (!caller || caller.isGuest || caller.role === 'member') return [];
  if (caller.userId === target.userId) return [];

  if (caller.role === 'owner') {
    const actions: GroupMemberAction[] = [];
    if (target.role === 'member' && isEligibleGroupMember(target)) actions.push('make_admin');
    if (target.role === 'admin') actions.push('remove_admin');
    if (target.role !== 'owner' && isEligibleGroupMember(target)) actions.push('transfer_ownership');
    if (target.role !== 'owner') actions.push('remove_from_group');
    return actions;
  }

  // Admin: plain members and guests only.
  return target.role === 'member' ? ['remove_from_group'] : [];
}

/** The org role check counts only for a conversation of the caller's org (docs/chat.md "W2-10 additions"). */
export interface GroupOperatorInput {
  kind: Conversation['kind'];
  callerRole: Member['role'] | undefined;
  orgRole: OrgRole | undefined;
  /** True when the conversation belongs to the caller's org. The client list holds only that org's channels. */
  sameOrg: boolean;
}

function isOrgAdmin(input: Pick<GroupOperatorInput, 'orgRole' | 'sameOrg'>): boolean {
  return input.sameOrg && (input.orgRole === 'owner' || input.orgRole === 'admin');
}

/**
 * May archive or unarchive a group: its owner or admin, or an org owner or admin of its org (docs/chat.md
 * "W2-10 additions"). Never a DM or ext_dm, and never a plain member, guest member or guest.
 */
export function canArchiveGroup(input: GroupOperatorInput): boolean {
  if (input.kind !== 'channel') return false;
  return input.callerRole === 'owner' || input.callerRole === 'admin' || isOrgAdmin(input);
}

/**
 * May dissolve a group (docs/chat.md "W2-11 additions"): the channel owner, or an org owner or admin of its
 * org. A channel admin is not enough, unlike archive. Never a DM, and never a member or guest.
 */
export function canDissolveGroup(input: GroupOperatorInput): boolean {
  if (input.kind !== 'channel') return false;
  return input.callerRole === 'owner' || isOrgAdmin(input);
}

/**
 * Actions an org owner or admin of a guest org has in an external group: removing the members who
 * joined in their own org. Those members never hold a group role, so no group owner could be asked
 * to do it for them. The viewer's own org is a guest org when the group's owner, admins or creator
 * (always host-org members) are external from the viewer's side. The server enforces the same rule.
 */
export function guestOrgActionsFor(
  isExternalGroup: boolean,
  createdBy: string,
  callerOrgRole: string,
  members: readonly GroupPerson[],
  caller: GroupPerson | undefined,
  target: GroupPerson
): GroupMemberAction[] {
  if (!isExternalGroup || !caller || caller.userId === target.userId) return [];
  if (callerOrgRole !== 'owner' && callerOrgRole !== 'admin') return [];
  // The creator joins in the host org too, which still tells the sides apart in a group left
  // without an owner or admins.
  const viewerInGuestOrg = members.some((m) => (m.role !== 'member' || m.userId === createdBy) && m.isExternal);
  return viewerInGuestOrg && !target.isExternal ? ['remove_from_group'] : [];
}

/** Members who may take over ownership when `callerUserId` leaves: eligible, and not the caller. */
export function eligibleSuccessors<T extends GroupPerson>(members: readonly T[], callerUserId: string): T[] {
  return members.filter((m) => m.userId !== callerUserId && isEligibleGroupMember(m));
}

const ROLE_RANK: Record<Member['role'], number> = { owner: 0, admin: 1, member: 2 };

/** Owner first, then admins, then everyone else; each group by name. */
export function sortGroupMembers<T extends Pick<Member, 'role' | 'displayName'>>(members: readonly T[]): T[] {
  return [...members].sort(
    (a, b) =>
      ROLE_RANK[a.role] - ROLE_RANK[b.role] ||
      a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' })
  );
}
