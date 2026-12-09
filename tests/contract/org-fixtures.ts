// Helpers for the W1-4 suites (org, teams, contacts). People are created through the target's
// fixtures (PostgreSQL rows for the server, the in-memory store for the demo transport), then signed
// in over HTTP, so every call below goes through the real session cookie and the Origin guard.
import { expect } from "bun:test";

import { freshIp, PASSWORD, WEB_ORIGIN } from "./fixtures.ts";
import type { AuditRow, ContractTarget } from "./harness.ts";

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
  opts: { cookie?: string; body?: unknown; rawBody?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = { "x-forwarded-for": freshIp(), origin: WEB_ORIGIN };
  if (opts.cookie !== undefined) headers.cookie = `${COOKIE}=${opts.cookie}`;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  // Sent as is, so a test can send malformed JSON.
  if (opts.rawBody !== undefined) {
    headers["content-type"] = "application/json";
    body = opts.rawBody;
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
  const user = await target.fixtures.createUser({ orgId, role });
  return { userId: user.userId, orgId: user.orgId, email: user.email, cookie: await signIn(target, user.email) };
}

/** An invited person (no password yet) with `role` in `orgId`. */
export async function invitedPerson(target: ContractTarget, orgId: string, role: Role = "member"): Promise<{ userId: string; email: string }> {
  const user = await target.fixtures.createUser({ orgId, role, status: "invited" });
  return { userId: user.userId, email: user.email };
}

/** A fresh org with one signed-in person per role. */
export async function orgWithRoles(target: ContractTarget): Promise<Record<Role, Person> & { orgId: string }> {
  const orgId = await target.fixtures.createOrg();
  const [owner, admin, member, guest] = await Promise.all([
    person(target, "owner", orgId),
    person(target, "admin", orgId),
    person(target, "member", orgId),
    person(target, "guest", orgId),
  ]);
  return { orgId, owner, admin, member, guest };
}

/** Marks a membership deactivated behind the API, for setups that are not under test. */
export async function deactivateInDb(target: ContractTarget, orgId: string, userId: string): Promise<void> {
  await target.fixtures.setMembership(orgId, userId, { deactivated: true });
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

/** Audit rows recorded for one org, oldest first. */
export function auditRows(target: ContractTarget, orgId: string): Promise<AuditRow[]> {
  return target.fixtures.auditRows(orgId);
}

/** Audit actions recorded for one org, oldest first. */
export function auditActions(target: ContractTarget, orgId: string): Promise<string[]> {
  return target.fixtures.auditActions(orgId);
}
