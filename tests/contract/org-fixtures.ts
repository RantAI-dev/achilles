// Helpers for the W1-4 suites (org, teams, contacts). People are created straight in the test
// database through fixtures.ts, then signed in over HTTP, so every call below goes through the real
// session cookie and the Origin guard. Server target only, like fixtures.ts.
import { expect } from "bun:test";

import { createOrg, createUser, exec, freshIp, PASSWORD, WEB_ORIGIN } from "./fixtures.ts";
import type { ContractTarget } from "./harness.ts";

const COOKIE = "achilles_session";

export type Role = "owner" | "admin" | "member" | "guest";

export interface Person {
  userId: string;
  orgId: string;
  email: string;
  cookie: string;
}

/** One API call with the session cookie, an allowed Origin and a fresh client IP. */
export function api(
  target: ContractTarget,
  method: string,
  path: string,
  opts: { cookie?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = { "x-forwarded-for": freshIp(), origin: WEB_ORIGIN };
  if (opts.cookie !== undefined) headers.cookie = `${COOKIE}=${opts.cookie}`;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  return target.fetch(path, { method, headers, body });
}

/** Signs `email` in and returns the session cookie value. */
export async function signIn(target: ContractTarget, email: string, password = PASSWORD): Promise<string> {
  const res = await api(target, "POST", "/v1/auth/login", { body: { email, password } });
  expect(res.status).toBe(200);
  const raw = res.headers.getSetCookie().find((line) => line.startsWith(`${COOKIE}=`));
  if (!raw) throw new Error("login returned no session cookie");
  return raw.split(";")[0].slice(COOKIE.length + 1);
}

/** An active person with `role` in `orgId` (a new org when omitted), already signed in. */
export async function person(target: ContractTarget, role: Role, orgId?: string): Promise<Person> {
  const user = await createUser({ orgId, role });
  return { userId: user.userId, orgId: user.orgId, email: user.email, cookie: await signIn(target, user.email) };
}

/** An invited person (no password yet) with `role` in `orgId`. */
export async function invitedPerson(orgId: string, role: Role = "member"): Promise<{ userId: string; email: string }> {
  const user = await createUser({ orgId, role, status: "invited" });
  return { userId: user.userId, email: user.email };
}

/** A fresh org with one signed-in person per role. */
export async function orgWithRoles(target: ContractTarget): Promise<Record<Role, Person> & { orgId: string }> {
  const orgId = await createOrg();
  const [owner, admin, member, guest] = await Promise.all([
    person(target, "owner", orgId),
    person(target, "admin", orgId),
    person(target, "member", orgId),
    person(target, "guest", orgId),
  ]);
  return { orgId, owner, admin, member, guest };
}

/** Marks a membership deactivated straight in the database, for setups that are not under test. */
export async function deactivateInDb(orgId: string, userId: string): Promise<void> {
  await exec("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2", orgId, userId);
}

export async function json<T = Record<string, unknown>>(res: Response, status: number): Promise<T> {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text) as T;
}

/** Creates a team through the API as `caller` and returns its body. */
export async function createTeam(
  target: ContractTarget,
  caller: Person,
  body: { leadId: string; memberIds?: string[]; handle?: string; name?: string; autoSpace?: boolean },
): Promise<TeamBody> {
  const handle = body.handle ?? `t-${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}`;
  const request: Record<string, unknown> = { handle, name: body.name ?? `Team ${handle}`, leadId: body.leadId };
  if (body.memberIds !== undefined) request.memberIds = body.memberIds;
  if (body.autoSpace !== undefined) request.autoSpace = body.autoSpace;
  const res = await api(target, "POST", "/v1/teams", { cookie: caller.cookie, body: request });
  return json<TeamBody>(res, 201);
}

export interface TeamBody {
  id: string;
  handle: string;
  name: string;
  description: string;
  leadId: string;
  autoSpace: boolean;
  defaultSpaceId: string | null;
  memberCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface Page<T> {
  data: T[];
  nextCursor: string | null;
}

/** Reads every page of a list endpoint with `limit` per page. */
export async function allPages<T>(target: ContractTarget, cookie: string, path: string, limit = 200): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 100; i++) {
    const sep = path.includes("?") ? "&" : "?";
    const url = `${path}${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const page = await json<Page<T>>(await api(target, "GET", url, { cookie }), 200);
    out.push(...page.data);
    if (page.nextCursor === null) return out;
    cursor = page.nextCursor;
  }
  throw new Error(`${path} did not finish paging`);
}

/** Rows of audit_logs for one org and action, newest last. */
export async function auditActions(orgId: string): Promise<string[]> {
  const { SQL } = await import("bun");
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is unset");
  const db = new SQL(url);
  try {
    const rows = (await db.unsafe("SELECT action FROM audit_logs WHERE org_id = $1 ORDER BY created_at, id", [orgId])) as {
      action: string;
    }[];
    return rows.map((row) => row.action);
  } finally {
    await db.close();
  }
}
