import type { CallerContext } from './handlers/auth';
import { normalizeEmail } from './http';
import { computeMembershipStatus, type DemoStore } from './store';
import type { AssetGrantRecord, AssetRecord, GrantRole, GrantSubjectType } from './workspaceStore';

/** One principal a grant may name for a caller, as a stored grant names its subject. */
export interface GrantSubjectRef {
  type: GrantSubjectType;
  id: string;
}

const ROLE_RANK: Record<GrantRole, number> = { viewer: 0, commenter: 1, editor: 2 };

export function grantRoleRank(role: GrantRole): number {
  return ROLE_RANK[role];
}

export function parseGrantRole(raw: string): GrantRole | undefined {
  return raw === 'viewer' || raw === 'commenter' || raw === 'editor' ? raw : undefined;
}

/**
 * The principals a grant may name for this caller (the server's `principals`): the caller
 * (`guest` for a guest, `user` otherwise), then every group holding an active membership
 * row for them in this org and every chat whose roster holds them. A guest gets neither, so
 * a group or chat grant never reaches one. Computed from the live rosters on every read, so
 * leaving a group or chat, or deleting it, ends the access at once.
 */
export function callerPrincipals(store: DemoStore, caller: CallerContext): GrantSubjectRef[] {
  if (caller.role === 'guest') return [{ type: 'guest', id: caller.userId }];
  const items: GrantSubjectRef[] = [{ type: 'user', id: caller.userId }];
  const seen = new Set<string>();
  for (const row of store.directory.userGroupMembers) {
    if (row.orgId !== caller.orgId || row.userId !== caller.userId || seen.has(row.groupId)) continue;
    if (!store.directory.findOrgUserGroup(caller.orgId, row.groupId)) continue;
    seen.add(row.groupId);
    items.push({ type: 'group', id: row.groupId });
  }
  for (const conv of store.chat.conversations.values()) {
    if (store.chat.findMember(conv, caller.orgId, caller.userId)) items.push({ type: 'conversation', id: conv.id });
  }
  return items;
}

/** The strongest direct grant role any of the caller's principals holds on the asset, in this org. */
export function directGrantRole(store: DemoStore, orgId: string, assetId: string, caller: CallerContext): GrantRole | undefined {
  const principals = new Set(callerPrincipals(store, caller).map((p) => `${p.type}\u0000${p.id}`));
  let best: GrantRole | undefined;
  for (const grant of store.workspace.grants) {
    if (grant.orgId !== orgId || grant.assetId !== assetId) continue;
    if (!principals.has(`${grant.subjectType}\u0000${grant.subjectId}`)) continue;
    if (best === undefined || grantRoleRank(grant.role) > grantRoleRank(best)) best = grant.role;
  }
  return best;
}

/**
 * The highest role the caller may grant, from their asset access (the server's
 * `grant_ceiling`): refused unless they may share, and an owner counts as an editor.
 * Null means the caller may not share at all.
 */
export function grantCeiling(access: { role: string; canShare: boolean }): GrantRole | null {
  if (!access.canShare) return null;
  if (access.role === 'commenter') return 'commenter';
  if (access.role === 'viewer') return 'viewer';
  return 'editor';
}

/** Whether a grant write of `role` over `previous` is new or a raise (the server's notify rule). */
export function isNewOrRaised(previous: GrantRole | undefined, role: GrantRole): boolean {
  return previous === undefined || grantRoleRank(role) > grantRoleRank(previous);
}

function isActivePerson(store: DemoStore, orgId: string, userId: string): boolean {
  const membership = store.findMembership(orgId, userId);
  const user = store.users.get(userId);
  return membership !== undefined && user !== undefined && computeMembershipStatus(user, membership) === 'active';
}

/**
 * The grant subject an email or group names in this org (the server's `resolve_sharee` and
 * `group_summary`): an active person by email (a `guest` subject for a guest), or a group
 * of the org. Every unresolved recipient reads the same: undefined.
 */
export function resolveShareSubject(
  store: DemoStore,
  orgId: string,
  target: { email: string } | { groupId: string },
): GrantSubjectRef | undefined {
  if ('email' in target) {
    const user = store.findUserByEmail(normalizeEmail(target.email));
    if (!user || !isActivePerson(store, orgId, user.id)) return undefined;
    const membership = store.findMembership(orgId, user.id)!;
    return { type: membership.role === 'guest' ? 'guest' : 'user', id: user.id };
  }
  const group = store.directory.findOrgUserGroup(orgId, target.groupId);
  return group ? { type: 'group', id: group.id } : undefined;
}

/** The active, non-guest members of one group in this org, ascending by id. */
export function activeGroupMemberIds(store: DemoStore, orgId: string, groupId: string): string[] {
  const ids = new Set<string>();
  for (const row of store.directory.userGroupMembers) {
    if (row.orgId !== orgId || row.groupId !== groupId) continue;
    const membership = store.findMembership(orgId, row.userId);
    if (!membership || membership.role === 'guest' || !isActivePerson(store, orgId, row.userId)) continue;
    ids.add(row.userId);
  }
  return [...ids].sort();
}

/**
 * The people a chat grant of this org reaches: its roster rows of this org, guests left out.
 * A guest and a person of another organization never had the access, so no frame names it to them.
 */
export function chatGrantMemberIds(store: DemoStore, orgId: string, conversationId: string): string[] {
  const members = store.chat.conversations.get(conversationId)?.members ?? [];
  return members
    .filter((m) => m.orgId === orgId && store.findMembership(orgId, m.userId)?.role !== 'guest')
    .map((m) => m.userId);
}

/** The stored grant naming `subject` on this asset in this org, if any. */
export function grantBySubject(
  store: DemoStore,
  orgId: string,
  assetId: string,
  subject: GrantSubjectRef,
): AssetGrantRecord | undefined {
  return store.workspace.grants.find(
    (g) => g.orgId === orgId && g.assetId === assetId && g.subjectType === subject.type && g.subjectId === subject.id,
  );
}

/**
 * Writes the `workspace_share` notification a new or raised grant earns (the server's
 * workspace notification source): the recipient for a person grant, each active
 * non-guest group member except the sharer for a group grant. A chat grant writes none:
 * the chat has its card. The target is the asset and the preview its title; `isTargetVisible` hides the row while the asset is trashed
 * or the recipient cannot view it.
 */
export function writeShareNotification(
  store: DemoStore,
  asset: AssetRecord,
  subject: GrantSubjectRef,
  sharedBy: string,
): void {
  if (subject.type === 'conversation') return;
  const recipients =
    subject.type === 'group'
      ? activeGroupMemberIds(store, asset.orgId, subject.id).filter((id) => id !== sharedBy)
      : [subject.id];
  for (const recipientUserId of recipients) {
    store.notifications.ingestDraft(store, {
      recipientOrgId: asset.orgId,
      recipientUserId,
      kind: 'workspace_share',
      source: 'workspace',
      actorId: sharedBy,
      target: { type: 'asset', id: asset.id, parentId: null },
      preview: asset.title,
      groupKey: null,
      groupSeq: null,
    });
  }
}
