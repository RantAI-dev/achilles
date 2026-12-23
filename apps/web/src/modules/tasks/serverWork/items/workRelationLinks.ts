import type { QueryClient } from '@tanstack/react-query';
import { formatMutationError } from '../../../../api/errors';
import type { ReplaceWorkLinks, WorkItemDetail } from '../../../../api/clients/work/items';
import { isGuestUser, workKeys } from './api';
import type { WorkScope } from './types';

export interface WorkLinkSetPatch {
  productIds?: readonly string[];
  featureIds?: readonly string[];
  blockedByIds?: readonly string[];
  relatedIds?: readonly string[];
  duplicateOfId?: string | null;
}

/**
 * Builds the replace-links PUT from the latest server detail. Every set the caller did not change
 * is copied verbatim, so hidden/restricted links and untouched relation kinds stay intact.
 */
export function buildLinkReplacement(
  detail: WorkItemDetail,
  patch: WorkLinkSetPatch = {},
): ReplaceWorkLinks {
  return {
    expectedVersion: detail.version,
    productIds: [...(patch.productIds ?? detail.productIds)],
    featureIds: [...(patch.featureIds ?? detail.featureIds)],
    blockedByIds: [...(patch.blockedByIds ?? detail.blockedByIds)],
    relatedIds: [...(patch.relatedIds ?? detail.relatedIds)],
    duplicateOfId:
      patch.duplicateOfId === undefined ? (detail.duplicateOfId ?? null) : patch.duplicateOfId,
  };
}

export function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((id) => setA.has(id));
}

export function withUniqueId(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? [...ids] : [...ids, id];
}

export function withoutId(ids: readonly string[], id: string): string[] {
  return ids.filter((value) => value !== id);
}

export function canManageWorkLinks(detail: WorkItemDetail, orgRole: string): boolean {
  return detail.capabilities.canManageLinks && !detail.isArchived && !isGuestUser(orgRole);
}

export function workLinksReadOnlyReason(detail: WorkItemDetail, orgRole: string): string | null {
  if (detail.isArchived) return 'Archived work is read-only.';
  if (isGuestUser(orgRole)) return 'Guests cannot change links on work.';
  if (!detail.capabilities.canManageLinks) return 'You cannot change links on this work.';
  return null;
}

/** Invalidates only the current actor, organization and session epoch's work queries. */
export async function invalidateWorkScope(
  queryClient: QueryClient,
  scope: WorkScope,
): Promise<void> {
  await queryClient.invalidateQueries({ queryKey: workKeys.root(scope) });
}

/**
 * Walks the duplicate chain from a candidate to see whether linking `sourceId -> candidateId`
 * would close a cycle. Returns the visited id path when it would, or null when it is safe.
 */
export async function duplicateCyclePath(
  readDetail: (id: string) => Promise<WorkItemDetail>,
  sourceId: string,
  candidateId: string,
): Promise<string[] | null> {
  const path: string[] = [candidateId];
  const seen = new Set<string>();
  let current: string | null = candidateId;
  while (current) {
    if (current === sourceId) return path;
    if (seen.has(current) || path.length > 100) return null;
    seen.add(current);
    const detail = await readDetail(current);
    current = detail.duplicateOfId ?? null;
    if (current) path.push(current);
  }
  return null;
}

export function duplicateCycleMessage(candidateLabel?: string): string {
  return candidateLabel
    ? `Cannot link ${candidateLabel} as a duplicate because it would create a duplicate cycle.`
    : 'Cannot save this duplicate because it would create a duplicate cycle.';
}

export function conflictRefreshMessage(error: unknown): string {
  const detail = formatMutationError(error).trim();
  const suffix = 'Refresh the latest values, review your draft, and try again.';
  return detail ? `${detail} ${suffix}` : suffix;
}
