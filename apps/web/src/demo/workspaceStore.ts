import orgFixture from './fixtures/org.json';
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
}

/** The star key of one (org, user, asset) row. */
export function starKey(orgId: string, userId: string, assetId: string): string {
  return `${orgId}\u0000${userId}\u0000${assetId}`;
}

/** Spaces, their explicit rows, assets, stars and the creation policy of the demo org (door 1 data). */
export class WorkspaceStore {
  spaces = new Map<string, SpaceRecord>();
  spaceMembers: SpaceMemberRecord[] = [];
  assets = new Map<string, AssetRecord>();
  stars = new Set<string>();
  policies = new Map<string, SpaceCreationPolicy>();

  reset(store: DemoStore): void {
    const now = store.nowIso();
    const orgId = orgFixture.id;
    this.spaces.clear();
    this.spaceMembers = [];
    this.assets.clear();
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
      });
      for (const userId of a.starredBy) this.stars.add(starKey(orgId, userId, a.id));
    }
  }
}
