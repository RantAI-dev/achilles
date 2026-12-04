// Helpers for the W2-11 suites: dissolve, restore, assign-owner and the admin Chats list
// (docs/chat.md "W2-11 additions"). Every call goes through the real session cookie and Origin guard.
import type { ContractTarget } from "./harness.ts";
import { api, json, type Person } from "./org-fixtures.ts";
import type { Page } from "./chat-fixtures.ts";

export type AdminChatState = "orphaned" | "archived" | "dissolved";

/** W2-11: one row of GET /v1/admin/conversations. Metadata only, never message content. */
export interface AdminConversation {
  id: string;
  name: string | null;
  state: AdminChatState;
  memberCount: number;
  ownerId: string | null;
  isOrphaned: boolean;
  createdBy: string;
  createdAt: string;
  archivedAt: string | null;
  archivedBy: string | null;
  dissolvedAt: string | null;
  dissolvedBy: string | null;
}

export const ADMIN_CONVERSATION_KEYS = [
  "archivedAt",
  "archivedBy",
  "createdAt",
  "createdBy",
  "dissolvedAt",
  "dissolvedBy",
  "id",
  "isOrphaned",
  "memberCount",
  "name",
  "ownerId",
  "state",
];

export function dissolve(target: ContractTarget, who: Person, id: string, body?: unknown): Promise<Response> {
  return api(target, "POST", `/v1/conversations/${id}/dissolve`, { cookie: who.cookie, body });
}

export function restore(target: ContractTarget, who: Person, id: string, body?: unknown): Promise<Response> {
  return api(target, "POST", `/v1/admin/conversations/${id}/restore`, { cookie: who.cookie, body });
}

export function assignOwner(target: ContractTarget, who: Person, id: string, body: unknown): Promise<Response> {
  return api(target, "POST", `/v1/admin/conversations/${id}/assign-owner`, { cookie: who.cookie, body });
}

/** GET /v1/admin/conversations with a raw query string (without the leading `?`). */
export function adminPage(target: ContractTarget, who: Person, query: string): Promise<Response> {
  return api(target, "GET", `/v1/admin/conversations${query ? `?${query}` : ""}`, { cookie: who.cookie });
}

/** Every row of one state, following nextCursor with `limit` per page; returns the pages in order. */
export async function adminPages(target: ContractTarget, who: Person, state: AdminChatState, limit = 200): Promise<AdminConversation[][]> {
  const pages: AdminConversation[][] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 100; i++) {
    const query: string = `state=${state}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const page: Page<AdminConversation> = await json<Page<AdminConversation>>(await adminPage(target, who, query), 200);
    pages.push(page.data);
    if (page.nextCursor === null) return pages;
    cursor = page.nextCursor;
  }
  throw new Error("/v1/admin/conversations did not finish paging");
}

export async function adminList(target: ContractTarget, who: Person, state: AdminChatState): Promise<AdminConversation[]> {
  return (await adminPages(target, who, state)).flat();
}

/** How many times `action` was audited in `orgId`. */
export async function auditCount(target: ContractTarget, orgId: string, action: string): Promise<number> {
  return (await target.fixtures.auditActions(orgId)).filter((a) => a === action).length;
}
