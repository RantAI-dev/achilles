import type { ConversationMemberRecord } from './chatStore';
import type { CallerContext } from './handlers/auth';
import type { DemoStore } from './store';
import { canViewAsset } from './workspaceAccess';

/**
 * The live-demo audience intersection for a channel agent answer: the
 * candidate assets every active current member of the channel may read,
 * judged against the live store (Space rows, direct grants, guest tuples),
 * never a cached roster. Anything that cannot be proven — unknown or
 * archived/dissolved or external conversation, an external member, an
 * unresolved member, a caller outside the channel, or an empty
 * intersection — answers privately to the caller alone. Confirmed inactive
 * rows (deactivated membership or deactivated user) are skipped first, even
 * when no user profile survives for them.
 */
export type ChannelWorkspaceIntersection =
  | { kind: 'shared'; assetIds: string[] }
  | { kind: 'private' };

const PRIVATE: ChannelWorkspaceIntersection = { kind: 'private' };

type MemberCaller = CallerContext | 'inactive' | 'private';

function memberCaller(
  store: DemoStore,
  convOrgId: string,
  row: ConversationMemberRecord
): MemberCaller {
  const membership = store.findMembership(row.orgId, row.userId);
  const user = store.users.get(row.userId);
  // Confirmed inactive first: a deactivated membership proves removal even
  // when the user record is gone, and a deactivated user is out either way.
  if (
    (membership !== undefined && membership.deactivatedAt !== null) ||
    (user !== undefined && user.status !== 'active')
  ) {
    return 'inactive';
  }
  if (row.orgId !== convOrgId) return 'private';
  if (!user || !membership) return 'private';
  const org = store.orgs.get(row.orgId);
  if (!org) return 'private';
  return { userId: row.userId, orgId: row.orgId, role: membership.role, user, membership, org };
}

export function resolveChannelWorkspaceIntersection(
  store: DemoStore,
  channelId: string,
  callerId: string,
  candidateAssetIds: string[]
): ChannelWorkspaceIntersection {
  const conv = store.chat.conversations.get(channelId);
  if (!conv || conv.archivedAt !== null || conv.dissolvedAt !== null) return PRIVATE;
  if (conv.isExternal || conv.kind === 'ext_dm' || conv.orgId === null) return PRIVATE;

  const callers: CallerContext[] = [];
  for (const row of conv.members) {
    const caller = memberCaller(store, conv.orgId, row);
    if (caller === 'private') return PRIVATE;
    if (caller === 'inactive') continue;
    if (!callers.some((c) => c.userId === caller.userId)) callers.push(caller);
  }
  if (callers.length === 0 || !callers.some((c) => c.userId === callerId)) return PRIVATE;

  const seen = new Set<string>();
  const assetIds: string[] = [];
  for (const assetId of candidateAssetIds) {
    if (seen.has(assetId)) continue;
    seen.add(assetId);
    const asset = store.workspace.assets.get(assetId);
    if (!asset || asset.trashedAt !== null) continue;
    if (callers.every((caller) => canViewAsset(store, asset, caller))) assetIds.push(assetId);
  }
  return assetIds.length > 0 ? { kind: 'shared', assetIds } : PRIVATE;
}
