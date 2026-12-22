import type { components } from '../api/schema.gen';
import type { CallerContext } from './handlers/auth';
import { computeMembershipStatus, type DemoStore, type TeamRecord } from './store';
import { directGrantRole } from './workspaceGrantAccess';
import {
  DEFAULT_SPACE_CREATION_POLICY,
  type AssetRecord,
  type GrantRole,
  type SpaceCreationPolicy,
  type SpaceMemberRecord,
  type SpaceRecord,
  type SpaceVisibility,
  guestSpaceKey,
  starKey,
} from './workspaceStore';

type SpaceResponse = components['schemas']['SpaceResponse'];
type AssetResponse = components['schemas']['AssetResponse'];

/** What the caller can do on one Space: derived from the org role, the team and the explicit rows. */
export interface SpaceRelation {
  manager: boolean;
  viewer: boolean;
  editor: boolean;
}

export function isOrgAdmin(role: CallerContext['role']): boolean {
  return role === 'owner' || role === 'admin';
}

/** The Space with this id when it belongs to `orgId`: another org's Space is simply not there. */
export function spaceOf(store: DemoStore, orgId: string, spaceId: string | null): SpaceRecord | undefined {
  const space = spaceId === null ? undefined : store.workspace.spaces.get(spaceId);
  return space && space.orgId === orgId ? space : undefined;
}

export function explicitRow(store: DemoStore, spaceId: string, userId: string): SpaceMemberRecord | undefined {
  return store.workspace.spaceMembers.find((m) => m.spaceId === spaceId && m.userId === userId);
}

function teamOf(store: DemoStore, space: SpaceRecord): TeamRecord | undefined {
  const team = space.teamId === null ? undefined : store.teams.get(space.teamId);
  return team && team.orgId === space.orgId ? team : undefined;
}

/** An active team member, as the teams handler counts them: a membership that is not deactivated. */
function isActiveTeamMember(store: DemoStore, orgId: string, teamId: string, userId: string): boolean {
  const tm = store.teamMembers.some((m) => m.orgId === orgId && m.teamId === teamId && m.userId === userId);
  const membership = store.findMembership(orgId, userId);
  const user = store.users.get(userId);
  return tm && membership !== undefined && user !== undefined && computeMembershipStatus(user, membership) !== 'deactivated';
}

/**
 * The rules of crates/achilles-workspace (rules 1-10): a company Space is open to the non-guest org; a team
 * Space follows its team; a private Space is only its explicit rows. Team and company Spaces give
 * management to the org owner and admin; a private Space does not. A guest has standing only through
 * explicit guest tuples: rows and team memberships left from before a demotion name the `user`
 * subject, which a guest is not.
 */
export function spaceRelation(store: DemoStore, space: SpaceRecord, caller: CallerContext): SpaceRelation {
  // A guest sees a Space only through explicit guest tuples, never through its visibility.
  if (caller.role === 'guest') {
    const granted = store.workspace.guestSpaceAccess.get(guestSpaceKey(caller.orgId, space.id, caller.userId));
    return { manager: false, viewer: granted?.viewer ?? false, editor: granted?.editor ?? false };
  }
  const row = explicitRow(store, space.id, caller.userId);
  const admin = isOrgAdmin(caller.role);
  const team = teamOf(store, space);
  let manager = (row !== undefined && (row.role === 'manager' || row.orgAdmin));
  if (space.visibility === 'company') manager = manager || admin;
  if (space.visibility === 'team') manager = manager || admin || team?.leadId === caller.userId;
  let viewer = manager || row !== undefined;
  if (space.visibility === 'company') viewer = true;
  if (space.visibility === 'team' && team) viewer = viewer || isActiveTeamMember(store, caller.orgId, team.id, caller.userId);
  const editor = manager || (viewer && space.defaultAccess === 'edit');
  return { manager, viewer, editor };
}

export function canViewSpace(store: DemoStore, spaceId: string, caller: CallerContext): boolean {
  const space = spaceOf(store, caller.orgId, spaceId);
  return space !== undefined && spaceRelation(store, space, caller).viewer;
}

export function toSpaceResponse(store: DemoStore, space: SpaceRecord, caller: CallerContext): SpaceResponse {
  const relation = spaceRelation(store, space, caller);
  const role = relation.manager ? 'manager' : relation.editor ? 'editor' : 'viewer';
  return {
    id: space.id,
    name: space.name,
    description: space.description,
    visibility: space.visibility,
    defaultAccess: space.defaultAccess,
    teamId: space.teamId,
    isTeamDefault: [...store.teams.values()].some((t) => t.orgId === space.orgId && t.defaultSpaceId === space.id),
    icon: space.icon,
    createdAt: space.createdAt,
    updatedAt: space.updatedAt,
    access: { role, canManage: relation.manager, canCreateAssets: relation.editor },
  };
}

/** Whether `role` may create a Space under `policy`. A team lead counts for admins_and_leads only. */
export function policyAllows(
  policy: SpaceCreationPolicy,
  role: CallerContext['role'],
  isTeamLead: boolean,
): boolean {
  if (policy === 'all_members') return role !== 'guest';
  if (isOrgAdmin(role)) return true;
  return policy === 'admins_and_leads' && isTeamLead;
}

export function policyOf(store: DemoStore, orgId: string): SpaceCreationPolicy {
  return store.workspace.policies.get(orgId) ?? DEFAULT_SPACE_CREATION_POLICY;
}

export function leadsAnyTeam(store: DemoStore, orgId: string, userId: string): boolean {
  return [...store.teams.values()].some((t) => t.orgId === orgId && t.leadId === userId);
}

/**
 * Whether the caller may create a Space under the org's creation policy: the rule POST /spaces and GET /settings
 * both answer with. Guests never may; a team lead counts under admins_and_leads only.
 */
export function canCreateSpaceUnderPolicy(store: DemoStore, caller: CallerContext): boolean {
  if (caller.role === 'guest') return false;
  return policyAllows(policyOf(store, caller.orgId), caller.role, leadsAnyTeam(store, caller.orgId, caller.userId));
}

/**
 * Whether the caller may create (or move a Space into) this visibility and team: the org's creation policy
 * first, then a team Space needs its team's lead unless the caller is an owner or admin.
 */
export function mayCreateIn(store: DemoStore, caller: CallerContext, visibility: SpaceVisibility, teamId: string | null): boolean {
  if (!canCreateSpaceUnderPolicy(store, caller)) return false;
  if (visibility !== 'team' || isOrgAdmin(caller.role)) return true;
  const team = teamId === null ? undefined : store.teams.get(teamId);
  return team !== undefined && team.orgId === caller.orgId && team.leadId === caller.userId;
}

/** The owner, the Space, the manager facts and the direct grant role of one asset for one caller. */
export interface AssetRelation {
  owner: boolean;
  space: SpaceRecord | undefined;
  spaceRel: SpaceRelation | undefined;
  grantRole: GrantRole | undefined;
  viewer: boolean;
}

export function assetRelation(store: DemoStore, asset: AssetRecord, caller: CallerContext): AssetRelation {
  const owner = asset.orgId === caller.orgId && asset.ownerId === caller.userId;
  const space = spaceOf(store, caller.orgId, asset.spaceId);
  const spaceRel = space ? spaceRelation(store, space, caller) : undefined;
  const grantRole = asset.orgId === caller.orgId ? directGrantRole(store, caller.orgId, asset.id, caller) : undefined;
  // A guest owner's standing inside a Space comes through the Space or a grant, never
  // from ownership alone: the server's owner tuples there name only `owner`, and rows
  // left from before a demotion name the `user` subject a guest is not.
  const ownerViewer = owner && !(caller.role === 'guest' && asset.spaceId !== null);
  return {
    owner,
    space,
    spaceRel,
    grantRole,
    viewer: asset.orgId === caller.orgId && (ownerViewer || (spaceRel?.viewer ?? false) || grantRole !== undefined),
  };
}

/** Whether the caller may see the asset at all: its owner, a viewer of its Space, or a direct grantee. */
export function canViewAsset(store: DemoStore, asset: AssetRecord, caller: CallerContext): boolean {
  return assetRelation(store, asset, caller).viewer;
}

/** The asset with this id when the caller can view it (trashed or not). */
export function viewedAsset(store: DemoStore, caller: CallerContext, assetId: string): AssetRecord | undefined {
  const asset = store.workspace.assets.get(assetId);
  return asset && canViewAsset(store, asset, caller) ? asset : undefined;
}

/**
 * The access an asset grants the caller, as the server's `asset_view` computes it: the role
 * is the strongest of owner, Space and direct grants; a direct editor grant renames and any
 * direct grant duplicates, but grants never confer share or move rights by themselves. A guest
 * never duplicates into My Drive: a Space asset needs viewer and editor on that Space (the
 * copy stays there), a My Drive asset needs ownership; a direct grant on the asset never counts.
 */
export function assetAccess(store: DemoStore, asset: AssetRecord, caller: CallerContext): AssetResponse['access'] {
  const rel = assetRelation(store, asset, caller);
  const inEditor = rel.spaceRel?.editor ?? false;
  const inManager = rel.spaceRel?.manager ?? false;
  const inViewer = rel.spaceRel?.viewer ?? false;
  const guest = caller.role === 'guest';
  const isPrivate = rel.space?.visibility === 'private';
  const role: AssetResponse['access']['role'] = rel.owner
    ? 'owner'
    : inEditor || rel.grantRole === 'editor'
      ? 'editor'
      : rel.grantRole === 'commenter'
        ? 'commenter'
        : 'viewer';
  return {
    role,
    canRename: (rel.owner && asset.spaceId === null) || inEditor || rel.grantRole === 'editor',
    // A guest moves only their own My Drive assets; a guest-owned asset in a Space stays.
    canMove: guest ? rel.owner && asset.spaceId === null : rel.space ? inEditor : rel.owner,
    canShare: guest ? false : rel.owner ? true : !rel.space ? false : isPrivate ? inManager : inManager || inEditor,
    canDuplicate: guest
      ? asset.spaceId === null
        ? rel.owner
        : inViewer && inEditor
      : rel.owner || inViewer || rel.grantRole !== undefined,
  };
}

export function toAssetResponse(
  store: DemoStore,
  asset: AssetRecord,
  caller: CallerContext,
  options?: { detail?: boolean }
): AssetResponse {
  const rel = assetRelation(store, asset, caller);
  const owner = store.users.get(asset.ownerId);
  const space = rel.space && rel.spaceRel?.viewer ? { id: rel.space.id, name: rel.space.name } : null;
  // List rows never carry the version; a single-asset answer carries the current file version.
  // The file summary rides on every answer, list rows included, as the server's rows do.
  const version = store.workspaceFiles.versionsByAsset.get(asset.id);
  const versionBlob = version ? store.chat.blobs.get(version.blobId) : undefined;
  const detail = options?.detail === true && version !== undefined;
  // A trashed asset refuses every mutation, so no action flag may offer one (the server's view).
  const access = assetAccess(store, asset, caller);
  const shownAccess =
    asset.trashedAt !== null ? { ...access, canRename: false, canMove: false, canShare: false, canDuplicate: false } : access;
  return {
    id: asset.id,
    kind: asset.kind,
    title: asset.title,
    owner: { id: asset.ownerId, displayName: owner?.displayName ?? '' },
    space,
    aiExcluded: asset.aiExcluded,
    spaceScope: asset.spaceId === null ? 'my_drive' : space !== null ? 'visible_space' : 'hidden_space',
    isStarred: store.workspace.stars.has(starKey(caller.orgId, caller.userId, asset.id)),
    createdAt: asset.createdAt,
    updatedAt: asset.updatedAt,
    trashedAt: asset.trashedAt,
    purgeAt: asset.purgeAt,
    access: shownAccess,
    fileSummary:
      asset.kind === 'file' && version
        ? {
            currentVersionId: version.id,
            sizeBytes: versionBlob?.sizeBytes ?? 0,
            contentType: versionBlob?.contentType ?? '',
            hasThumbnail: version.thumbnailBlobId !== null,
          }
        : null,
    currentVersion: detail
      ? {
          id: version.id,
          versionNumber: version.versionNumber,
          sizeBytes: versionBlob?.sizeBytes ?? 0,
          contentType: versionBlob?.contentType ?? '',
          filename: versionBlob?.filename ?? asset.title,
          hasThumbnail: version.thumbnailBlobId !== null,
        }
      : null,
  };
}
