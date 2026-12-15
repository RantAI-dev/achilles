// Fixtures for the W4-2a workspace contract suites (workspace-spaces, workspace-assets) and the teams
// suite's workspace check. Server target only. Written by the lead before the build; do not edit to make
// the suites pass.
import { expect } from "bun:test";

import { exec, postAdvanceJobs } from "./fixtures.ts";
import { json } from "./org-fixtures.ts";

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
 * sweeper cannot claim it first (plan section 14, item 2).
 */
export async function syncOrgTuples(orgId: string): Promise<void> {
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
