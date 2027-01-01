// Fixtures for the W4-2a workspace contract suites (workspace-spaces, workspace-assets, and the sharing suites
// that still run on the server only). Written by the lead before the build. Each helper takes the target: the
// server runs the SQL it always ran, and the demo target calls `contractWorkspace` (apps/web/src/demo/
// workspaceContract.ts), which writes the same rows into the demo store. Do not edit to make the suites pass.
import { expect } from "bun:test";

import { exec, postAdvanceJobs } from "./fixtures.ts";
import type { ContractTarget } from "./harness.ts";
import { api, json, type Person } from "./org-fixtures.ts";

export type SpaceVisibility = "company" | "team" | "private";
export type SpaceDefaultAccess = "view" | "edit";
export type SpaceCreationPolicy = "admins_only" | "admins_and_leads" | "all_members";

export interface SpaceAccess {
  role: "manager" | "editor" | "viewer";
  canManage: boolean;
  canCreateAssets: boolean;
}

export interface Space {
  id: string;
  name: string;
  description: string;
  visibility: SpaceVisibility;
  defaultAccess: SpaceDefaultAccess;
  teamId: string | null;
  icon: string;
  createdAt: string;
  updatedAt: string;
  access: SpaceAccess;
}

export interface SpaceMember {
  userId: string;
  displayName: string;
  role: "manager" | "member";
}

export interface SpaceSettings {
  spaceCreationPolicy: SpaceCreationPolicy;
  canCreateSpace: boolean;
}

export type AssetKind = "file" | "doc" | "sheet" | "slide" | "form" | "base";

export interface AssetAccess {
  role: "owner" | "editor" | "commenter" | "viewer";
  canRename: boolean;
  canMove: boolean;
  canShare: boolean;
  canDuplicate: boolean;
}

export interface Asset {
  id: string;
  kind: AssetKind;
  title: string;
  owner: { id: string; displayName: string };
  space: { id: string; name: string } | null;
  isStarred: boolean;
  createdAt: string;
  updatedAt: string;
  trashedAt: string | null;
  purgeAt: string | null;
  access: AssetAccess;
}

/**
 * Gives the members of `orgId` their org tuples the way the org member backfill job does after a deploy.
 * The job is scheduled one hour ahead and advanced by hand with the same hour, so the server's background
 * sweeper cannot claim it first (plan section 14, item 2). The demo derives access at read time: nothing to do.
 */
export async function syncOrgTuples(target: ContractTarget, orgId: string): Promise<void> {
  if (target.name === "demo") {
    const { contractWorkspace } = await import("../../apps/web/src/demo/transport.ts");
    contractWorkspace.syncOrgTuples(orgId);
    return;
  }
  await exec(
    `INSERT INTO scheduled_jobs (id, org_id, kind, dedupe_key, payload, run_at)
     VALUES ($1, $2, 'contacts.org_member_backfill', 'all', '{"afterUserId": null}'::jsonb, now() + interval '1 hour')`,
    Bun.randomUUIDv7(),
    orgId,
  );
  const report = await json<{ processed: number; succeeded: number; failed: number; retried: number }>(
    await postAdvanceJobs({ orgId, advanceSeconds: 3600, kind: "contacts.org_member_backfill" }),
    200,
  );
  expect(report.succeeded).toBeGreaterThanOrEqual(1);
}

/**
 * An asset of a closed kind, as rows written before the closure remain: created as a Base
 * through the API, then rekinded behind it. The returned object carries the changed kind.
 */
export async function oldAsset(
  target: ContractTarget,
  who: Person,
  kind: AssetKind,
  title = "Old plan",
  spaceId?: string,
): Promise<Asset> {
  const base = await json<Asset>(
    await api(target, "POST", "/v1/workspace/assets", {
      cookie: who.cookie,
      body: { kind: "base", title, ...(spaceId === undefined ? {} : { spaceId }) },
    }),
    201,
  );
  if (kind === "base") return base;
  await target.fixtures.setAssetKind(base.id, kind);
  return { ...base, kind };
}

/**
 * A conversation grant behind the API, as a chat-created document's grant row and its
 * asset tuples leave it (crates/achilles-workspace/src/tuples.rs `grant_tuples`).
 */
export async function grantConversation(
  target: ContractTarget,
  orgId: string,
  assetId: string,
  conversationId: string,
  role: "viewer" | "commenter" | "editor",
  grantedBy: string,
): Promise<void> {
  if (target.name === "demo") {
    const { contractWorkspace } = await import("../../apps/web/src/demo/transport.ts");
    contractWorkspace.grantConversation(orgId, assetId, conversationId, role, grantedBy);
    return;
  }
  await exec(
    "INSERT INTO workspace_asset_grants (id, org_id, asset_id, subject_type, subject_id, role, granted_by) VALUES ($1, $2, $3, 'conversation', $4, $5, $6)",
    Bun.randomUUIDv7(),
    orgId,
    assetId,
    conversationId,
    role,
    grantedBy,
  );
  const relations = role === "editor" ? ["editor", "commenter", "viewer"] : role === "commenter" ? ["commenter", "viewer"] : ["viewer"];
  for (const relation of relations) {
    await exec(
      "INSERT INTO permission_tuples (id, org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation) VALUES ($1, $2, 'asset', $3, $4, 'conversation', $5, 'member')",
      Bun.randomUUIDv7(),
      orgId,
      assetId,
      relation,
      conversationId,
    );
  }
}

/** Trashes an asset behind the API, the way W4-2d will: the trash pair set by SQL, updated_at untouched. */
export async function trashAsset(target: ContractTarget, assetId: string): Promise<void> {
  if (target.name === "demo") {
    const { contractWorkspace } = await import("../../apps/web/src/demo/transport.ts");
    contractWorkspace.trashAsset(assetId);
    return;
  }
  await exec("UPDATE workspace_assets SET trashed_at = now(), purge_at = now() + interval '30 days' WHERE id = $1", assetId);
}

/** Stars an asset behind the API, as a star row the API would have written. */
export async function starAssetBehindApi(target: ContractTarget, orgId: string, userId: string, assetId: string): Promise<void> {
  if (target.name === "demo") {
    const { contractWorkspace } = await import("../../apps/web/src/demo/transport.ts");
    contractWorkspace.starAssetBehindApi(orgId, userId, assetId);
    return;
  }
  await exec(
    "INSERT INTO workspace_asset_stars (id, org_id, user_id, asset_id) VALUES ($1, $2, $3, $4)",
    Bun.randomUUIDv7(),
    orgId,
    userId,
    assetId,
  );
}

/** Sets updated_at on each asset to `isoTime`, so a sort key ties and only the id orders the rows. */
export async function setAssetsUpdatedAt(target: ContractTarget, assetIds: string[], isoTime: string): Promise<void> {
  if (target.name === "demo") {
    const { contractWorkspace } = await import("../../apps/web/src/demo/transport.ts");
    contractWorkspace.setAssetsUpdatedAt(assetIds, isoTime);
    return;
  }
  // Bun's SQL sends arrays as text, so pass the PostgreSQL array literal itself.
  await exec("UPDATE workspace_assets SET updated_at = $1::timestamptz WHERE id = ANY($2::uuid[])", isoTime, `{${assetIds.join(",")}}`);
}

/**
 * Sets a share link's expiry `offsetSeconds` from now (negative is the past), so the suite can make it expired
 * without waiting. The server offsets the database's now(), the clock its open check reads, so this process's
 * clock never decides. The demo transport has no share links yet: its suites run on the server only, so the demo
 * branch throws.
 */
export async function setShareLinkExpiresAt(target: ContractTarget, linkId: string, offsetSeconds: number): Promise<void> {
  if (target.name === "demo") {
    const { contractWorkspace } = await import("../../apps/web/src/demo/transport.ts");
    contractWorkspace.setShareLinkExpiresAt(linkId, new Date(Date.now() + offsetSeconds * 1000).toISOString());
    return;
  }
  await exec("UPDATE workspace_share_links SET expires_at = now() + make_interval(secs => $2) WHERE id = $1", linkId, offsetSeconds);
}
