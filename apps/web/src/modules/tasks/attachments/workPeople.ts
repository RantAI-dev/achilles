import type { Transport } from '../../../api/http';
import {
  createGrant,
  listGrantsPage,
  type AssetResponse,
} from '../../../api/clients/workspace';
import type { ResourceRef } from '../../../api/clients/work/resources';
import { formatMutationError, isApiError } from '../../../api/errors';

export interface WorkPerson {
  id: string;
  name: string;
  email: string;
}

export interface WorkPeopleTarget {
  assigneeId?: string | null;
  reporterId?: string | null;
  watcherIds?: readonly string[];
}

export interface ShareFailure {
  name: string;
  reason: string;
}

export interface ShareOutcome {
  shared: string[];
  keptExisting: string[];
  failed: ShareFailure[];
}

export function workspaceResourceTypeForKind(kind: string): string {
  if (kind === 'file') return 'file';
  if (kind === 'base') return 'base';
  if (kind === 'sheet') return 'sheet';
  if (kind === 'slide') return 'slide';
  if (kind === 'form') return 'form';
  return 'document';
}

export function workItemResourceRef(asset: Pick<AssetResponse, 'id' | 'kind'>): ResourceRef {
  return {
    sourceModule: 'workspace',
    resourceType: workspaceResourceTypeForKind(asset.kind),
    resourceId: asset.id,
    partType: null,
    partId: null,
    revisionId: null,
  };
}

export function isWorkspaceFile(
  source: Pick<ResourceRef, 'sourceModule' | 'resourceType'> | null | undefined,
  asset?: Pick<AssetResponse, 'kind'> | null,
): boolean {
  if (asset?.kind === 'file') return true;
  return Boolean(source && source.sourceModule === 'workspace' && source.resourceType === 'file');
}

/** Unique assignee, reporter, and watchers on a work item, excluding the given ids (caller, owner). */
export function resolveWorkRecipients(
  item: WorkPeopleTarget,
  people: readonly WorkPerson[],
  excludeIds: readonly (string | null | undefined)[],
): WorkPerson[] {
  const excluded = new Set(excludeIds.filter((id): id is string => Boolean(id)));
  const rawIds = [item.assigneeId, item.reporterId, ...(item.watcherIds ?? [])];
  const byId = new Map(people.map((person) => [person.id, person]));
  const seen = new Set<string>();
  const out: WorkPerson[] = [];
  for (const id of rawIds) {
    if (!id || excluded.has(id) || seen.has(id)) continue;
    seen.add(id);
    const match = byId.get(id);
    out.push(match ?? { id, name: 'Unknown member', email: '' });
  }
  return out;
}

export function formatNameList(names: readonly string[]): string {
  if (names.length === 0) return '';
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export const KEEP_DRIVE_ACCESS_NOTICE =
  'They keep access after they leave the project, until it is removed in Drive.';

export function describeShareRecipients(recipients: readonly WorkPerson[]): string {
  if (recipients.length === 0) {
    return 'No other people are assigned, reporting, or watching this work yet.';
  }
  return `Viewer access for ${formatNameList(recipients.map((person) => person.name))}. ${KEEP_DRIVE_ACCESS_NOTICE} People who already have access keep what they have.`;
}

/** For a form that can still share while `peopleNote` stands in for the names. */
export function formatSharePeopleNote(
  recipients: readonly WorkPerson[],
  peopleNote?: string,
): string {
  if (peopleNote) return `${peopleNote} ${KEEP_DRIVE_ACCESS_NOTICE}`;
  return describeShareRecipients(recipients);
}

async function listAllGrantSubjects(
  transport: Transport,
  assetId: string,
): Promise<{ ids: Set<string>; emails: Set<string> }> {
  const ids = new Set<string>();
  const emails = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = await listGrantsPage(transport, assetId, cursor, 100);
    for (const grant of page.data) {
      if (grant.subject.type === 'user' || grant.subject.type === 'guest') {
        ids.add(grant.subject.id);
        if (grant.subject.email) emails.add(grant.subject.email.trim().toLowerCase());
      }
    }
    cursor = page.nextCursor ?? null;
  } while (cursor);
  return { ids, emails };
}

/**
 * Grants viewer access to each work person who does not already have a direct grant (or ownership).
 * Never downgrades existing access; records per-person failures so the file stays linked.
 */
export async function shareAssetWithWorkPeople(
  transport: Transport,
  assetId: string,
  ownerId: string | null | undefined,
  recipients: readonly WorkPerson[],
): Promise<ShareOutcome> {
  if (recipients.length === 0) return { shared: [], keptExisting: [], failed: [] };

  let existingIds = new Set<string>();
  let existingEmails = new Set<string>();
  try {
    const existing = await listAllGrantSubjects(transport, assetId);
    existingIds = existing.ids;
    existingEmails = existing.emails;
  } catch (err) {
    const reason = formatMutationError(err);
    return {
      shared: [],
      keptExisting: [],
      failed: recipients.map((person) => ({ name: person.name, reason })),
    };
  }
  if (ownerId) existingIds.add(ownerId);

  const shared: string[] = [];
  const keptExisting: string[] = [];
  const failed: ShareFailure[] = [];

  for (const person of recipients) {
    const normalizedEmail = person.email.trim().toLowerCase();
    if (existingIds.has(person.id) || (normalizedEmail && existingEmails.has(normalizedEmail))) {
      keptExisting.push(person.name);
      continue;
    }
    if (!normalizedEmail) {
      failed.push({ name: person.name, reason: 'No email address available.' });
      continue;
    }
    try {
      await createGrant(transport, assetId, { email: person.email.trim(), role: 'viewer' });
      shared.push(person.name);
    } catch (err) {
      if (isApiError(err, 'share_self_grant') || isApiError(err, 'conflict')) {
        keptExisting.push(person.name);
        continue;
      }
      failed.push({ name: person.name, reason: formatMutationError(err) });
    }
  }
  return { shared, keptExisting, failed };
}

export function formatShareOutcome(outcome: ShareOutcome): {
  notice: string | null;
  warning: string | null;
} {
  const notice =
    outcome.shared.length > 0
      ? `Shared as viewer with ${formatNameList(outcome.shared)}.`
      : null;
  if (outcome.failed.length === 0) return { notice, warning: null };
  const details = outcome.failed.map((entry) => `${entry.name} (${entry.reason})`).join('; ');
  return {
    notice,
    warning: `File stays linked, but sharing failed for: ${details}`,
  };
}
