// Access-loss hint frames on the demo door, mirroring the server's `permission.revoked` and
// `asset.trashed` events: the frame names only an asset or Space id, never a title, and the
// web re-reads the open file to decide. The demo store is one browser's world, so recipients
// resolve from its member and grant rows the way the server resolves them from tuples.
import { publishTo } from './callsEvents';
import type { CallerContext } from './handlers/auth';
import { computeMembershipStatus, type DemoStore } from './store';
import { spaceRelation } from './workspaceAccess';
import type { AssetRecord, SpaceDefaultAccess, SpaceRecord, SpaceVisibility } from './workspaceStore';
import { isShareLinkExpired, publishShareLinkRevoked } from './workspaceShareLinkAccess';

function publishRevoked(
  store: DemoStore,
  orgId: string,
  userIds: Iterable<string>,
  type: 'permission.revoked' | 'asset.trashed',
  data: Record<string, unknown>
): void {
  const unique = [...new Set(userIds)];
  // Mirror the server: a frame reaching more than one person is flagged broad, so the web
  // spreads its re-read over seconds instead of letting everyone read at once.
  const framed = unique.length > 1 ? { ...data, broad: true } : data;
  for (const userId of unique) {
    publishTo(store, orgId, userId, type, framed);
  }
}

function groupMembers(store: DemoStore, groupId: string): string[] {
  return store.directory.userGroupMembers.filter((m) => m.groupId === groupId).map((m) => m.userId);
}

function teamMembers(store: DemoStore, teamId: string): string[] {
  return store.teamMembers.filter((m) => m.teamId === teamId).map((m) => m.userId);
}

/**
 * Every candidate's effective level on one Space, by the demo's own `spaceRelation`:
 * manager/editor/viewer bits (7/3/1, none 0), so the numeric order is the role order and a
 * before/after comparison frames exactly the people a change demotes. The framed set and
 * the readable set cannot drift (a guest never reads by visibility; org admins and owners
 * read a team Space without membership). `asOf` overrides visibility/team/defaultAccess
 * for a before-change read.
 */
export function spaceAccessLevels(
  store: DemoStore,
  orgId: string,
  spaceId: string,
  asOf?: { visibility: SpaceVisibility; teamId: string | null; defaultAccess?: SpaceDefaultAccess }
): Map<string, number> {
  const space = store.workspace.spaces.get(spaceId);
  if (!space || space.orgId !== orgId) return new Map();
  const orgRecord = store.orgs.get(orgId);
  if (!orgRecord) return new Map();
  const effective: SpaceRecord = asOf
    ? {
        ...space,
        visibility: asOf.visibility,
        teamId: asOf.teamId,
        ...(asOf.defaultAccess !== undefined ? { defaultAccess: asOf.defaultAccess } : {}),
      }
    : space;
  const candidates = new Set<string>();
  for (const m of store.memberships) {
    if (m.orgId === orgId) candidates.add(m.userId);
  }
  for (const m of store.workspace.spaceMembers) {
    if (m.orgId === orgId && m.spaceId === spaceId) candidates.add(m.userId);
  }
  for (const key of store.workspace.guestSpaceAccess.keys()) {
    const [keyOrg, keySpace, keyUser] = key.split('\u0000');
    if (keyOrg === orgId && keySpace === spaceId && keyUser) candidates.add(keyUser);
  }
  const levels = new Map<string, number>();
  for (const userId of candidates) {
    const user = store.users.get(userId);
    const membership = store.findMembership(orgId, userId);
    if (!user || !membership) continue;
    if (computeMembershipStatus(user, membership) === 'deactivated') continue;
    const caller: CallerContext = {
      userId,
      orgId,
      role: membership.role,
      user,
      membership,
      org: orgRecord,
    };
    const rel = spaceRelation(store, effective, caller);
    levels.set(userId, (rel.manager ? 4 : 0) | (rel.editor ? 2 : 0) | (rel.viewer ? 1 : 0));
  }
  return levels;
}

/** The people of one Space in the demo store: every candidate granted viewer, as above. */
export function spacePeople(
  store: DemoStore,
  orgId: string,
  spaceId: string,
  asOf?: { visibility: SpaceVisibility; teamId: string | null; defaultAccess?: SpaceDefaultAccess }
): string[] {
  return [...spaceAccessLevels(store, orgId, spaceId, asOf)]
    .filter(([, level]) => (level & 1) === 1)
    .map(([userId]) => userId);
}

/** People who held a Space only through its old visibility/team: frame each with the Space id. */
export function publishSpacePeopleRemoved(
  store: DemoStore,
  orgId: string,
  spaceId: string,
  userIds: Iterable<string>
): void {
  publishRevoked(store, orgId, userIds, 'permission.revoked', { spaceId });
}

/** Everyone with an access path to one asset: owner, direct and group grantees, Space people. */
export function assetPeople(store: DemoStore, asset: AssetRecord): string[] {
  const users: string[] = [asset.ownerId];
  for (const grant of store.workspace.grants) {
    if (grant.orgId !== asset.orgId || grant.assetId !== asset.id) continue;
    if (grant.subjectType === 'group') {
      users.push(...groupMembers(store, grant.subjectId));
    } else {
      users.push(grant.subjectId);
    }
  }
  if (asset.spaceId) users.push(...spacePeople(store, asset.orgId, asset.spaceId));
  return users;
}

/** A grant was deleted: frame its subject (a group subject fans out to its members). */
export function publishGrantRevoked(
  store: DemoStore,
  orgId: string,
  assetId: string,
  subjectType: string,
  subjectId: string
): void {
  const data = { assetId };
  if (subjectType === 'group') {
    publishRevoked(store, orgId, groupMembers(store, subjectId), 'permission.revoked', data);
  } else if (subjectType === 'team') {
    publishRevoked(store, orgId, teamMembers(store, subjectId), 'permission.revoked', data);
  } else {
    publishRevoked(store, orgId, [subjectId], 'permission.revoked', data);
  }
}

/** A Space member was removed: frame that person with the Space id. */
export function publishSpaceMemberRemoved(
  store: DemoStore,
  orgId: string,
  spaceId: string,
  userId: string
): void {
  publishRevoked(store, orgId, [userId], 'permission.revoked', { spaceId });
}

/** An asset left a Space: frame the old Space's people with the asset id. */
export function publishAssetMovedFrom(
  store: DemoStore,
  orgId: string,
  assetId: string,
  fromSpaceId: string | null
): void {
  if (!fromSpaceId) return;
  publishRevoked(store, orgId, spacePeople(store, orgId, fromSpaceId), 'permission.revoked', {
    assetId,
  });
}

/** An asset was trashed: frame everyone with access to it, and the viewers of each of its
 *  live share links with `share_link.revoked`, as the server writes both rows. */
export function publishAssetTrashed(store: DemoStore, asset: AssetRecord): void {
  publishRevoked(store, asset.orgId, assetPeople(store, asset), 'asset.trashed', {
    assetId: asset.id,
  });
  const nowMs = Date.now();
  for (const link of store.workspace.shareLinks) {
    if (link.orgId !== asset.orgId || link.assetId !== asset.id) continue;
    if (link.revokedAt !== null || isShareLinkExpired(link, nowMs)) continue;
    publishShareLinkRevoked(store, asset.orgId, asset.id, link.id, 'asset_trashed');
  }
}

/** A team or user-group member was removed: frame that person with no ids. */
export function publishMembershipRevoked(store: DemoStore, orgId: string, userId: string): void {
  publishRevoked(store, orgId, [userId], 'permission.revoked', {});
}
