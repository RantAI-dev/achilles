// Access-loss hint frames on the demo door, mirroring the server's `permission.revoked` and
// `asset.trashed` events: the frame names only an asset or Space id, never a title, and the
// web re-reads the open file to decide. The demo store is one browser's world, so recipients
// resolve from its member and grant rows the way the server resolves them from tuples.
import { publishTo } from './callsEvents';
import type { DemoStore } from './store';
import type { AssetRecord } from './workspaceStore';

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
 * The people of one Space in the demo store, following the server's rules: explicit member
 * rows, plus the implicit readers — every active org member of a company Space, and the
 * team's members of a team Space. `asOf` overrides visibility/team for a before-change read.
 */
export function spacePeople(
  store: DemoStore,
  orgId: string,
  spaceId: string,
  asOf?: { visibility: string; teamId: string | null }
): string[] {
  const users = store.workspace.spaceMembers
    .filter((m) => m.orgId === orgId && m.spaceId === spaceId)
    .map((m) => m.userId);
  const space = store.workspace.spaces.get(spaceId);
  const visibility = asOf?.visibility ?? space?.visibility;
  const teamId = asOf ? asOf.teamId : (space?.teamId ?? null);
  if (space && space.orgId === orgId) {
    if (visibility === 'company') {
      users.push(
        ...store.memberships
          .filter((m) => m.orgId === orgId && m.deactivatedAt === null)
          .map((m) => m.userId)
      );
    } else if (visibility === 'team' && teamId) {
      users.push(...teamMembers(store, teamId));
    }
  }
  return users;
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

/** An asset was trashed: frame everyone with access to it. */
export function publishAssetTrashed(store: DemoStore, asset: AssetRecord): void {
  publishRevoked(store, asset.orgId, assetPeople(store, asset), 'asset.trashed', {
    assetId: asset.id,
  });
}

/** A team or user-group member was removed: frame that person with no ids. */
export function publishMembershipRevoked(store: DemoStore, orgId: string, userId: string): void {
  publishRevoked(store, orgId, [userId], 'permission.revoked', {});
}
