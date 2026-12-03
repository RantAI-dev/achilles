import type { FeatureKey } from '../../api/access';
import { isApiError } from '../../api/errors';
import type { ContactsTab } from '../../store/types';

/** Whether a Contacts tab is accessible for the current role and capabilities. */
export function isContactsTabVisible(
  tab: ContactsTab,
  isGuest: boolean,
  canAccess: (key: FeatureKey) => boolean
): boolean {
  if (tab === 'org') return true;
  if (tab === 'teams' || tab === 'external') return !isGuest;
  if (tab === 'groups') return !isGuest && canAccess('chat');
  return canAccess('agents');
}

/** Falls back to `org` when the stored Contacts tab is hidden by role or feature gating. */
export function effectiveContactsTab(
  tab: ContactsTab,
  isGuest: boolean,
  canAccess: (key: FeatureKey) => boolean
): ContactsTab {
  return isContactsTabVisible(tab, isGuest, canAccess) ? tab : 'org';
}

/** Formats an API mutation failure per plan decision 17 (field errors first, else envelope message). */
export function formatMutationError(err: unknown): string {
  if (isApiError(err)) {
    if (err.fieldErrors.length > 0) {
      return err.fieldErrors.map((fieldError) => fieldError.message).join(' ');
    }
    return err.message;
  }
  return err instanceof Error ? err.message : 'Request failed.';
}
