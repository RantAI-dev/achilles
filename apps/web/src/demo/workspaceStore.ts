import { randomUuid } from '../lib/randomUuid';
import orgFixture from './fixtures/org.json';
import workspaceContentFixture from './fixtures/workspace-content.json';
import workspaceFixture from './fixtures/workspace.json';
import type { DemoStore } from './store';

/**
 * The team the demo seeds with autoSpace on. seed-dev turns it on too (AUTO_SPACE_TEAM_ID in
 * crates/achilles-server/src/seed_dev/fixtures.rs); a unit test pins the two together.
 */
export const AUTO_SPACE_TEAM_ID = 'abba459e-8f2d-5ac3-900c-5b961a21b6ff';

export type SpaceVisibility = 'company' | 'team' | 'private';
export type SpaceDefaultAccess = 'view' | 'edit';
export type SpaceCreationPolicy = 'admins_only' | 'admins_and_leads' | 'all_members';
export type SpaceMemberRole = 'manager' | 'member';

/** The policy an org has until an owner or admin changes it (the server's default). */
export const DEFAULT_SPACE_CREATION_POLICY: SpaceCreationPolicy = 'admins_and_leads';

export interface SpaceRecord {
  id: string;
  orgId: string;
  name: string;
  description: string;
  visibility: SpaceVisibility;
  defaultAccess: SpaceDefaultAccess;
  teamId: string | null;
  icon: string;
  createdAt: string;
  updatedAt: string;
}

/** An explicit row. Company and team Spaces may hold manager rows; a member row only on a private Space. */
export interface SpaceMemberRecord {
  orgId: string;
  spaceId: string;
  userId: string;
  role: SpaceMemberRole;
  /** The org owner or admin the row was written for: a member row with this flag manages the Space. */
  orgAdmin: boolean;
}

export interface AssetRecord {
  id: string;
  orgId: string;
  kind: string;
  title: string;
  ownerId: string;
  spaceId: string | null;
  trashedAt: string | null;
  purgeAt: string | null;
  createdAt: string;
  updatedAt: string;
  aiExcluded: boolean;
}

/** The role one direct grant gives on an asset, weakest first. */
export type GrantRole = 'viewer' | 'commenter' | 'editor';

/** Who a grant may name: a person (`user` or `guest`), a user group, or a chat (only create-from-chat writes one). */
export type GrantSubjectType = 'user' | 'guest' | 'group' | 'conversation';

/** One direct, non-owner grant on an asset (the server's `workspace_asset_grants` row). */
export interface AssetGrantRecord {
  id: string;
  orgId: string;
  assetId: string;
  subjectType: GrantSubjectType;
  subjectId: string;
  role: GrantRole;
  grantedBy: string | null;
  createdAt: string;
  /** Monotonic creation order: the millisecond `createdAt` ties where the server's microsecond key cannot. */
  seq: number;
}

/** Who may open a link: members of the org, or members and registered guests. */
export type ShareLinkAudience = 'members' | 'members_and_guests';

/**
 * One share link on an asset (the server's `workspace_share_links` row). Only the token's
 * SHA-256 hex is kept; the raw token exists solely in the create response.
 */
export interface ShareLinkRecord {
  id: string;
  orgId: string;
  assetId: string;
  tokenHash: string;
  role: GrantRole;
  audience: ShareLinkAudience;
  expiresAt: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
  createdBy: string;
  createdAt: string;
  /** Monotonic creation order: the millisecond `createdAt` ties where the server's microsecond key cannot. */
  seq: number;
}

/** One person's use of one link (the server's `workspace_share_link_uses` row). */
export interface ShareLinkUseRecord {
  orgId: string;
  linkId: string;
  userId: string;
  firstUsedAt: string;
  lastUsedAt: string;
}

/** The star key of one (org, user, asset) row. */
export function starKey(orgId: string, userId: string, assetId: string): string {
  return `${orgId}\u0000${userId}\u0000${assetId}`;
}

/** The guest Space access key of one (org, space, guest user) tuple pair. */
export function guestSpaceKey(orgId: string, spaceId: string, userId: string): string {
  return `${orgId}\u0000${spaceId}\u0000${userId}`;
}

/** Spaces, their explicit rows, assets, grants, stars and the creation policy of the demo org (door 1 data). */
export class WorkspaceStore {
  spaces = new Map<string, SpaceRecord>();
  spaceMembers: SpaceMemberRecord[] = [];
  assets = new Map<string, AssetRecord>();
  grants: AssetGrantRecord[] = [];
  shareLinks: ShareLinkRecord[] = [];
  shareLinkUses: ShareLinkUseRecord[] = [];
  /** Guest Space tuples the server writes as `guest` permission rows, keyed by guestSpaceKey. */
  guestSpaceAccess = new Map<string, { viewer: boolean; editor: boolean }>();
  stars = new Set<string>();
  policies = new Map<string, SpaceCreationPolicy>();

  reset(store: DemoStore): void {
    const now = store.nowIso();
    const orgId = orgFixture.id;
    this.spaces.clear();
    this.spaceMembers = [];
    this.assets.clear();
    this.grants = [];
    this.shareLinks = [];
    this.shareLinkUses = [];
    this.guestSpaceAccess.clear();
    this.stars.clear();
    this.policies.clear();

    for (const s of workspaceFixture.spaces) {
      this.spaces.set(s.id, {
        id: s.id,
        orgId,
        name: s.name,
        description: s.description,
        visibility: s.visibility as SpaceVisibility,
        defaultAccess: s.defaultAccess as SpaceDefaultAccess,
        teamId: s.teamId,
        icon: s.icon,
        createdAt: now,
        updatedAt: now,
      });
      for (const m of s.members) {
        this.spaceMembers.push({ orgId, spaceId: s.id, userId: m.userId, role: m.role as SpaceMemberRole, orgAdmin: m.orgAdmin });
      }
    }

    const seededContent = workspaceContentFixture as Record<string, { aiExcluded?: boolean }>;
    for (const a of workspaceFixture.assets) {
      this.assets.set(a.id, {
        id: a.id,
        orgId,
        kind: a.kind,
        title: a.title,
        ownerId: a.ownerId,
        spaceId: a.spaceId,
        trashedAt: null,
        purgeAt: null,
        createdAt: now,
        updatedAt: now,
        // The seeded content fixture decides the starting flag, so a seeded exclusion
        // (the HR guidelines) survives seeding and a duplicate never drops it.
        aiExcluded: seededContent[a.id]?.aiExcluded === true,
      });
      for (const userId of a.starredBy) this.stars.add(starKey(orgId, userId, a.id));
    }

    // The fixture grant names a person; seed-dev seeds no grant, so only the demo holds this one.
    // The subject is a guest when the person's org membership is a guest's, and the asset's
    // owner granted it. The fixture carries no grant id, so the row takes a fresh one per reset.
    for (const g of workspaceFixture.grants) {
      const asset = this.assets.get(g.assetId);
      if (!asset) continue;
      const membership = store.findMembership(orgId, g.userId);
      this.grants.push({
        id: randomUuid(),
        orgId,
        assetId: g.assetId,
        subjectType: membership?.role === 'guest' ? 'guest' : 'user',
        subjectId: g.userId,
        role: g.role as GrantRole,
        grantedBy: asset.ownerId,
        createdAt: now,
        seq: store.nextSeq(),
      });
    }
  }
}
