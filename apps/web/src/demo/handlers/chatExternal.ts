import type { ConversationRecord } from '../chatStore';
import { type FieldError, fieldError, parseUuid } from '../http';
import type { DemoStore } from '../store';
import { NIL_UUID, findAcceptedExternalPeerOrg, isActiveOrgMember } from './chatShared';

/** One resolved external-group addition: the org whose roster row the user joins in. */
export interface ExternalMemberAddition {
  orgId: string;
  userId: string;
}

/**
 * Route 2/7 resolution steps 1 and 2 for one id (docs/chat.md PR3b): an active non-guest member of
 * the caller's org joins in the caller's org; otherwise an accepted external contact (both
 * memberships active and non-guest) joins in the contact's org.
 */
function resolveExternalCandidate(
  store: DemoStore,
  callerOrgId: string,
  callerUserId: string,
  targetUserId: string
): ExternalMemberAddition | null {
  const ownRole = isActiveOrgMember(store, callerOrgId, targetUserId);
  if (ownRole !== null && ownRole !== 'guest') {
    return { orgId: callerOrgId, userId: targetUserId };
  }
  const contactOrgId = findAcceptedExternalPeerOrg(store, callerOrgId, callerUserId, targetUserId);
  if (contactOrgId !== null) {
    return { orgId: contactOrgId, userId: targetUserId };
  }
  return null;
}

/**
 * Route 2 with `isExternal: true`: colleagues join in the caller's org, accepted contacts join in
 * their own org, everything else is a 400 on `/memberIds/<i>`. Duplicates and the caller's own id
 * are ignored, as without the flag.
 */
export function resolveExternalCreatorIds(
  store: DemoStore,
  callerOrgId: string,
  callerUserId: string,
  rawIds: readonly string[],
  fieldPrefix: string,
  errors: FieldError[]
): ExternalMemberAddition[] {
  const seen = new Set<string>();
  const out: ExternalMemberAddition[] = [];
  for (let i = 0; i < rawIds.length; i += 1) {
    const parsed = parseUuid(rawIds[i]);
    if (!parsed || parsed === NIL_UUID) {
      errors.push(fieldError(`${fieldPrefix}/${i}`, 'invalid', 'User must be a valid userId.'));
      continue;
    }
    if (parsed === callerUserId || seen.has(parsed)) continue;
    const addition = resolveExternalCandidate(store, callerOrgId, callerUserId, parsed);
    if (!addition) {
      errors.push(
        fieldError(
          `${fieldPrefix}/${i}`,
          'invalid',
          'User must be an active member of your organization or an accepted external contact.'
        )
      );
      continue;
    }
    seen.add(parsed);
    out.push(addition);
  }
  return out;
}

/**
 * Route 7 in an external group: every id resolves first, as in Rust (`ext_group.rs`). A contact org
 * joins only when the caller's roster row is in the host org, or the contact's org already has a
 * roster row in the group (the third-org rule). An existing member that resolves is not returned,
 * so it is not added or named in the system message; one that no longer resolves is a 400.
 */
export function resolveExternalGroupIds(
  store: DemoStore,
  conv: ConversationRecord,
  callerOrgId: string,
  callerUserId: string,
  rawIds: readonly string[],
  fieldPrefix: string,
  errors: FieldError[]
): ExternalMemberAddition[] {
  const seen = new Set<string>();
  const out: ExternalMemberAddition[] = [];
  for (let i = 0; i < rawIds.length; i += 1) {
    const parsed = parseUuid(rawIds[i]);
    if (!parsed || parsed === NIL_UUID) {
      errors.push(fieldError(`${fieldPrefix}/${i}`, 'invalid', 'User must be a valid userId.'));
      continue;
    }
    if (seen.has(parsed)) continue;
    const addition = resolveExternalCandidate(store, callerOrgId, callerUserId, parsed);
    if (!addition) {
      errors.push(
        fieldError(
          `${fieldPrefix}/${i}`,
          'invalid',
          'User must be an active member of your organization or an accepted external contact.'
        )
      );
      continue;
    }
    if (addition.orgId !== callerOrgId) {
      const callerRow = conv.members.find((m) => m.userId === callerUserId);
      const callerInHost = callerRow !== undefined && callerRow.orgId === conv.orgId;
      const orgAlreadyInGroup = conv.members.some((m) => m.orgId === addition.orgId);
      if (!callerInHost && !orgAlreadyInGroup) {
        errors.push(
          fieldError(
            `${fieldPrefix}/${i}`,
            'invalid',
            'That organization can join only through the host org or when it already has a member in this group.'
          )
        );
        continue;
      }
    }
    seen.add(parsed);
    // An existing member resolves but is already in the group, so the insert skips it (ON CONFLICT).
    if (!conv.members.some((m) => m.userId === parsed)) out.push(addition);
  }
  return out;
}
